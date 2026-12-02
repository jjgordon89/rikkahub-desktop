//! Rikkahub PC — Tauri shell.
//!
//! The Bun-compiled `rikkahub-server.exe` is spawned as a sidecar so the existing HTTP +
//! SSE backend keeps working unchanged. The webview points at the sidecar's loopback
//! address. The shell adds:
//!   - Window lifecycle (custom titlebar commands, drag region)
//!   - Custom data directory (persisted in user-config.json, exported to sidecar via env)
//!   - Sidecar startup wait + graceful shutdown on app exit

use std::{
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU16, Ordering},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, RunEvent, WindowEvent,
};
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
use tauri_plugin_shell::{
    process::{CommandChild, CommandEvent},
    ShellExt,
};

/// Startup marker bundle for the UI address: the sidecar prints RIKKAHUB_UI_ORIGIN
/// (final origin), RIKKAHUB_UI_ENTRY (initial hop; points to the old origin's relay page
/// when origin relay is active), and RIKKAHUB_PORT in fixed order. The server is the
/// single source of truth; fallback for missing UI_* markers lives here (contract tests
/// guarantee UI_* precedes RIKKAHUB_PORT).
#[derive(Debug, Clone)]
struct UiStartup {
    port: u16,
    ui_origin: String,
    ui_entry: String,
}

impl UiStartup {
    /// Fallback when UI_* markers are missing: matches UI_HOST ("localhost") in port-binding.ts.
    /// Contract tests read this file to keep the literal in sync with the server.
    fn fallback(port: u16) -> Self {
        Self {
            port,
            ui_origin: format!("http://localhost:{port}"),
            ui_entry: format!("http://localhost:{port}/"),
        }
    }
}

#[derive(Default)]
struct SidecarState {
    child: Mutex<Option<CommandChild>>,
    /// Actual sidecar HTTP port once known (0 = not started yet). Needed by the
    /// graceful-shutdown path so we can POST /api/app/shutdown before killing.
    port: AtomicU16,
}

/// Request graceful sidecar shutdown before the shell exits. The server flushes state.json,
/// dirty DB rows, active generations, and WAL checkpoints before returning 200 — killing
/// after 200 is lossless. Returns false on connect/write/read failure or timeout (~3s max),
/// in which case the caller falls back to a hard kill. On Windows, child.kill() calls
/// TerminateProcess (no SIGTERM hook), so this HTTP channel is the only graceful path.
fn request_sidecar_shutdown(port: u16) -> bool {
    use std::io::{Read, Write};
    let addr = match format!("127.0.0.1:{port}").parse() {
        Ok(a) => a,
        Err(_) => return false,
    };
    let Ok(mut stream) = std::net::TcpStream::connect_timeout(&addr, Duration::from_millis(500))
    else {
        return false;
    };
    let _ = stream.set_write_timeout(Some(Duration::from_millis(500)));
    // Server flush (trailing state write + live DB reconcile + checkpoint) takes ms; allow 2.5s.
    let _ = stream.set_read_timeout(Some(Duration::from_millis(2500)));
    // HTTP/1.1 header line endings must be CRLF: Rust multiline string literals normalize to
    // bare LF, which Bun rejects with 505 HTTP Version Not Supported (causing hard kills and
    // false "unclean shutdown" warnings on next launch).
    let request = format!(
        "POST /api/app/shutdown HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
    );
    if stream.write_all(request.as_bytes()).is_err() {
        return false;
    }
    let mut buf = [0u8; 256];
    match stream.read(&mut buf) {
        Ok(n) if n > 0 => String::from_utf8_lossy(&buf[..n]).starts_with("HTTP/1.1 200"),
        _ => false,
    }
}

/// Take the child out of the state and shut it down: graceful HTTP first, hard kill after.
fn shutdown_sidecar(state: &SidecarState) {
    let Some(child) = state.child.lock().unwrap().take() else {
        return;
    };
    let port = state.port.load(Ordering::Relaxed);
    if port != 0 && request_sidecar_shutdown(port) {
        // 200 confirms data is flushed and the server is exiting; wait briefly before fallback kill.
        thread::sleep(Duration::from_millis(300));
    }
    let _ = child.kill();
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct UserConfig {
    /// Absolute path to where pc-data should live. None = default (next to exe).
    data_dir: Option<String>,
    /// Whether closing the main window hides to the tray (true) or quits (false).
    /// None = default-on, matching the convention of most modern desktop clients.
    #[serde(default)]
    minimize_to_tray: Option<bool>,
    /// Preserve unknown fields across load-save round-trips so keys written by newer
    /// versions are not silently dropped on downgrade.
    #[serde(flatten)]
    extra: serde_json::Map<String, serde_json::Value>,
}

/// User config lives in the user's roaming AppData so it survives uninstall+reinstall.
fn config_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("Failed to resolve app config dir: {e}"))?;
    fs::create_dir_all(&dir).map_err(|e| format!("Failed to create config dir: {e}"))?;
    Ok(dir.join("user-config.json"))
}

fn load_user_config(app: &AppHandle) -> UserConfig {
    let Ok(path) = config_path(app) else {
        return UserConfig::default();
    };
    let Ok(text) = fs::read_to_string(&path) else {
        return UserConfig::default();
    };
    match serde_json::from_str(&text) {
        Ok(cfg) => cfg,
        Err(_) => {
            // On parse failure, move the corrupted file aside for recovery instead of
            // letting the next save overwrite data_dir/tray settings with defaults.
            let _ = fs::rename(&path, path.with_extension("json.corrupted"));
            UserConfig::default()
        }
    }
}

/// Serialize all config read-modify-write paths (set_data_dir, set_minimize_to_tray,
/// installer handoff merge) so concurrent writers cannot clobber each other's fields or
/// truncate the shared temp file. Recovers from poisoned locks to avoid permanently blocking writes.
static CONFIG_WRITE_LOCK: Mutex<()> = Mutex::new(());

fn lock_config_write() -> std::sync::MutexGuard<'static, ()> {
    CONFIG_WRITE_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn save_user_config(app: &AppHandle, cfg: &UserConfig) -> Result<(), String> {
    let path = config_path(app)?;
    let text = serde_json::to_string_pretty(cfg)
        .map_err(|e| format!("Failed to serialize config: {e}"))?;
    // Atomic temp+rename write with sync_all before rename so a crash or power loss
    // cannot leave a truncated config file that resets data_dir to the default.
    let tmp = path.with_extension("json.tmp");
    {
        let mut file = fs::File::create(&tmp).map_err(|e| format!("Failed to write config: {e}"))?;
        file.write_all(text.as_bytes())
            .map_err(|e| format!("Failed to write config: {e}"))?;
        file.sync_all().map_err(|e| format!("Failed to flush config: {e}"))?;
    }
    fs::rename(&tmp, &path).map_err(|e| format!("Failed to commit config: {e}"))?;
    Ok(())
}

/// Consume the installer's data-dir handoff file (NSIS_HOOK_POSTINSTALL writes the
/// chosen path as a plain-text single line). The installer must never write
/// user-config.json itself: rewriting a JSON it doesn't fully parse clobbers every
/// field it doesn't know about — that's exactly how `minimize_to_tray: false` kept
/// resurrecting to default-on after every update. We merge here via
/// load-modify-save (all other fields survive), then delete the handoff.
/// Must run before the first resolve_data_dir call so a fresh install's choice takes
/// effect on the very first launch.
/// Dual-format decoding: newer installers write UTF-16LE with BOM (since Unicode NSIS
/// FileWrite uses the system ANSI codepage, breaking non-ASCII UTF-8 paths); without BOM,
/// fall back to UTF-8 for backward compatibility with older installers.
fn decode_handoff_text(bytes: &[u8]) -> Option<String> {
    if bytes.len() >= 2 && bytes[0] == 0xFF && bytes[1] == 0xFE {
        let units: Vec<u16> = bytes[2..]
            .chunks_exact(2)
            .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
            .collect();
        return String::from_utf16(&units).ok();
    }
    String::from_utf8(bytes.to_vec()).ok()
}

fn consume_installer_data_dir_handoff(app: &AppHandle) {
    let Ok(config_dir) = app.path().app_config_dir() else {
        return;
    };
    let handoff = config_dir.join("installer-data-dir.txt");
    let Ok(bytes) = fs::read(&handoff) else {
        return;
    };
    let Some(text) = decode_handoff_text(&bytes) else {
        // Unreadable handoff (e.g. non-ASCII ANSI from an older installer): remove it
        // so we don't retry and fail on every launch.
        eprintln!("[rikkahub] installer handoff file is neither UTF-16LE(BOM) nor UTF-8; discarding");
        let _ = fs::remove_file(&handoff);
        return;
    };
    let path = text.trim();
    if !path.is_empty() {
        let _guard = lock_config_write();
        let mut cfg = load_user_config(app);
        if cfg.data_dir.as_deref() != Some(path) {
            cfg.data_dir = Some(path.to_string());
            if save_user_config(app, &cfg).is_err() {
                // Save failed (disk/permissions): keep the handoff file to retry next launch.
                return;
            }
        }
    }
    let _ = fs::remove_file(&handoff);
}

/// Resolve the effective data directory in this priority order:
///   1. env var `RIKKAHUB_PC_DATA_DIR` (developer/test override)
///   2. value persisted in user-config.json (written only by this shell — either the
///      Settings UI's set_data_dir command, or the startup merge of the installer's
///      plain-text handoff file; the installer never writes the JSON itself)
///   3. `pc-data/` next to the running exe (portable default)
fn resolve_data_dir(app: &AppHandle) -> PathBuf {
    if let Ok(env) = std::env::var("RIKKAHUB_PC_DATA_DIR") {
        if !env.trim().is_empty() {
            return PathBuf::from(env);
        }
    }
    let cfg = load_user_config(app);
    if let Some(dir) = cfg.data_dir {
        if !dir.trim().is_empty() {
            return PathBuf::from(dir);
        }
    }
    exe_dir().join("pc-data")
}

fn exe_dir() -> PathBuf {
    std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf))
        .unwrap_or_else(|| PathBuf::from("."))
}

/// Block until the sidecar prints its `RIKKAHUB_PORT:<n>` marker (meaning Bun.serve bound
/// successfully — the UI_* markers arrive earlier on the same stream) or the child dies.
/// Since the server binds the port before running migrations, the marker normally arrives
/// within seconds; keep waiting as long as the child is alive instead of imposing a hard
/// timeout that could kill a large migration. Real failures (port exhaustion, locked data dir,
/// migration crash) exit the child and surface via `RIKKAHUB_FATAL`.
fn wait_for_sidecar_startup(
    port_rx: std::sync::mpsc::Receiver<UiStartup>,
    child_dead: &AtomicBool,
    fatal_message: &Mutex<Option<String>>,
) -> Result<UiStartup, String> {
    let started = Instant::now();
    let mut last_log = Instant::now();
    loop {
        if child_dead.load(Ordering::Acquire) {
            return Err(startup_failure_message(fatal_message));
        }
        match port_rx.recv_timeout(Duration::from_millis(200)) {
            Ok(startup) => return Ok(startup),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                if last_log.elapsed() >= Duration::from_secs(10) {
                    last_log = Instant::now();
                    eprintln!(
                        "[startup] still waiting for sidecar port marker ({}s, child alive)...",
                        started.elapsed().as_secs()
                    );
                }
            }
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                // stdout pump task ended without ever emitting a port marker — the sidecar
                // process has exited. Treat it the same as child_dead.
                return Err(startup_failure_message(fatal_message));
            }
        }
    }
}

/// Format the startup failure message. Prefer the `RIKKAHUB_FATAL:<code>:<message>` marker
/// emitted by the sidecar before exiting (which carries the actual cause such as port
/// exhaustion, instance lock, or migration failure); fall back to a generic message otherwise.
fn startup_failure_message(fatal_message: &Mutex<Option<String>>) -> String {
    if let Some(message) = fatal_message.lock().unwrap().clone() {
        return format!("Rikkahub AgentX failed to start:\n\n{message}");
    }
    "Rikkahub AgentX failed to start: the backend process exited unexpectedly.\n\n\
     Please restart and try again. Diagnostic logs are in pc-data/logs/server.log under the install directory."
        .to_string()
}

type FatalMessage = Arc<Mutex<Option<String>>>;

fn spawn_sidecar(
    app: &AppHandle,
) -> Result<(CommandChild, Arc<AtomicBool>, FatalMessage, std::sync::mpsc::Receiver<UiStartup>), String> {
    let data_dir = resolve_data_dir(app);
    fs::create_dir_all(&data_dir)
        .map_err(|e| format!("Failed to create data dir {}: {e}", data_dir.display()))?;

    let shell = app.shell();
    let cmd = shell
        .sidecar("rikkahub-server")
        .map_err(|e| format!("Sidecar binary `rikkahub-server` not found: {e}"))?
        // `--no-open` skips the sidecar's "auto-launch system browser" behavior, which is
        // meant for portable / standalone use. Inside the Tauri shell the webview already
        // navigates to the same URL, so a second browser window would just be noise.
        // `--ui-shell` tells the sidecar there IS a UI consumer behind it: origin relay
        // (hosting a temporary relay page on the old origin to migrate UI state when the
        // origin changes) is only enabled when a UI consumer is present.
        .args(["--no-open", "--ui-shell"])
        .env("RIKKAHUB_PC_DATA_DIR", &data_dir);
        // NOTE: we deliberately do NOT pass PORT here. The sidecar now picks its own port
        // (8080 by default, walking up on conflict) and reports the actual value via the
        // `RIKKAHUB_PORT:<n>` stdout marker parsed below. Hardcoding 8080 would make the
        // auto-port feature impossible, since the env override has higher priority than the
        // user's preferred-port setting.

    let (mut rx, child) = cmd
        .spawn()
        .map_err(|e| format!("Failed to spawn sidecar: {e}"))?;

    // Tie the sidecar's lifetime to the shell process via a Windows Job Object so that even
    // if the user kills `rikkahub.exe` from Task Manager (or it crashes), the kernel reaps
    // `rikkahub-server.exe` along with it. Without this the sidecar would linger as an orphan
    // holding its port and the next launch would fail to bind.
    #[cfg(windows)]
    bind_to_kill_on_close_job(child.pid());

    // Tracks whether the sidecar process terminated. Used by the readiness loop to detect
    // the "port already owned, our spawn died on EADDRINUSE" failure mode.
    let dead = Arc::new(AtomicBool::new(false));
    let dead_clone = dead.clone();

    // Single-line diagnostic marker (`RIKKAHUB_FATAL:<code>:<message>`) emitted before exit,
    // captured by the stdout pump and displayed by startup_failure_message.
    let fatal: FatalMessage = Arc::new(Mutex::new(None));
    let fatal_clone = fatal.clone();

    // The sidecar prints its startup markers on stdout once Bun.serve binds:
    // `RIKKAHUB_UI_ORIGIN:<url>` / `RIKKAHUB_UI_ENTRY:<url>`(in that order, both before
    // the port line — server contract) and a final `RIKKAHUB_PORT:<n>`. We accumulate the
    // UI_* pair and forward the whole bundle when the port line arrives, so the waiting
    // thread that receives it is guaranteed to have both addresses (missing → fallback).
    let (port_tx, port_rx) = std::sync::mpsc::channel::<UiStartup>();
    let port_tx_clone = port_tx.clone();

    // Pipe sidecar stdout/stderr to the host stdout so `cargo tauri dev` users see logs.
    // In release this is silent because of the `windows_subsystem = "windows"` attribute.
    tauri::async_runtime::spawn(async move {
        let mut ui_origin: Option<String> = None;
        let mut ui_entry: Option<String> = None;
        while let Some(event) = rx.recv().await {
            match event {
                CommandEvent::Stdout(line) => {
                    if let Ok(text) = String::from_utf8(line) {
                        let trimmed = text.trim_end();
                        eprintln!("[sidecar] {}", trimmed);
                        // Only the first hit matters; the channel is consumed once by the
                        // setup wait.
                        if let Some(rest) = trimmed.strip_prefix("RIKKAHUB_UI_ORIGIN:") {
                            let value = rest.trim();
                            if !value.is_empty() && ui_origin.is_none() {
                                ui_origin = Some(value.to_string());
                            }
                        } else if let Some(rest) = trimmed.strip_prefix("RIKKAHUB_UI_ENTRY:") {
                            let value = rest.trim();
                            if !value.is_empty() && ui_entry.is_none() {
                                ui_entry = Some(value.to_string());
                            }
                        } else if let Some(rest) = trimmed.strip_prefix("RIKKAHUB_PORT:") {
                            if let Ok(p) = rest.trim().parse::<u16>() {
                                // Only trust a complete pair; fall back together if either is missing.
                                let startup = match (ui_origin.take(), ui_entry.take()) {
                                    (Some(origin), Some(entry)) => UiStartup { port: p, ui_origin: origin, ui_entry: entry },
                                    _ => UiStartup::fallback(p),
                                };
                                let _ = port_tx_clone.send(startup);
                            }
                        }
                        // `RIKKAHUB_FATAL:<code>:<message>`: code aligns with exit code (logged only);
                        // message is user-readable text provided by the server.
                        if let Some(rest) = trimmed.strip_prefix("RIKKAHUB_FATAL:") {
                            let message = rest
                                .split_once(':')
                                .map(|(_, m)| m.trim().to_string())
                                .unwrap_or_else(|| rest.to_string());
                            if !message.is_empty() {
                                *fatal_clone.lock().unwrap() = Some(message);
                            }
                        }
                    }
                }
                CommandEvent::Stderr(line) => {
                    if let Ok(text) = String::from_utf8(line) {
                        eprintln!("[sidecar:err] {}", text.trim_end());
                    }
                }
                CommandEvent::Error(err) => {
                    eprintln!("[sidecar:error] {err}");
                }
                CommandEvent::Terminated(payload) => {
                    eprintln!("[sidecar] terminated: {payload:?}");
                    dead_clone.store(true, Ordering::Release);
                    break;
                }
                _ => {}
            }
        }
        // Stream closed without an explicit Terminated event — treat as dead too.
        dead_clone.store(true, Ordering::Release);
    });

    Ok((child, dead, fatal, port_rx))
}

/// On Windows, putting the sidecar into a Job Object with `KILL_ON_JOB_CLOSE` ensures the OS
/// will terminate the child when the parent's last handle to the job closes — i.e., when
/// `rikkahub.exe` exits for any reason, including SIGKILL-equivalents. The job is held by an
/// open HANDLE we deliberately *don't* close so it stays alive for the parent's whole life.
#[cfg(windows)]
fn bind_to_kill_on_close_job(child_pid: u32) {
    use std::mem::size_of;
    use windows::Win32::Foundation::{CloseHandle, HANDLE};
    use windows::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, SetInformationJobObject,
        JobObjectExtendedLimitInformation, JOBOBJECT_BASIC_LIMIT_INFORMATION,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows::Win32::System::Threading::{OpenProcess, PROCESS_ALL_ACCESS};

    static JOB_HANDLE: std::sync::OnceLock<usize> = std::sync::OnceLock::new();

    unsafe {
        // Lazily create the singleton job — first sidecar spawn establishes it; later spawns
        // (e.g. after a data-dir change + restart) attach to the same job.
        let job_raw = *JOB_HANDLE.get_or_init(|| {
            let job = CreateJobObjectW(None, windows::core::PCWSTR::null()).unwrap_or_default();
            if job.is_invalid() {
                return 0;
            }
            let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
                BasicLimitInformation: JOBOBJECT_BASIC_LIMIT_INFORMATION {
                    LimitFlags: JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
                    ..Default::default()
                },
                ..Default::default()
            };
            let _ = SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const _,
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            );
            let _ = &mut info; // keep alive past the call
            job.0 as usize
        });
        if job_raw == 0 {
            return;
        }
        let job = HANDLE(job_raw as *mut _);
        let proc = match OpenProcess(PROCESS_ALL_ACCESS, false, child_pid) {
            Ok(h) => h,
            Err(err) => {
                eprintln!("[sidecar:job] OpenProcess failed: {err:?}");
                return;
            }
        };
        if AssignProcessToJobObject(job, proc).is_err() {
            eprintln!("[sidecar:job] AssignProcessToJobObject failed (already in a job?)");
        }
        // We intentionally close only the per-call process handle, not the job handle —
        // the job must outlive this function so the OS keeps the kill-on-close semantics.
        let _ = CloseHandle(proc);
    }
}

#[tauri::command]
fn get_data_dir(app: AppHandle) -> Result<String, String> {
    Ok(resolve_data_dir(&app).to_string_lossy().into_owned())
}

#[tauri::command]
fn set_data_dir(app: AppHandle, path: String) -> Result<(), String> {
    let trimmed = path.trim().to_string();
    let _guard = lock_config_write();
    let mut cfg = load_user_config(&app);
    cfg.data_dir = if trimmed.is_empty() { None } else { Some(trimmed) };
    save_user_config(&app, &cfg)
}

// --- System tray: hide-on-close + click-to-restore -------------------------
//
// The tray lets the window hide instead of quitting on close, so background
// work (SSE streams, long tool calls, in-flight requests) keeps running while
// the UI is dismissed. A menu entry gives an explicit "Quit" path so closing
// to tray never becomes a trap where the user can never exit.

struct TrayStrings {
    show: &'static str,
    quit: &'static str,
    tooltip: &'static str,
}

/// Build the tray label set from the system locale. We only need to distinguish
/// Chinese vs. everything-else (the app's two UI locales); rebuilding the tray
/// on the fly when the user switches languages isn't worth it for two items.
fn tray_strings() -> TrayStrings {
    let is_zh = sys_locale::get_locale()
        .map(|l| l.starts_with("zh"))
        .unwrap_or(false);
    if is_zh {
        TrayStrings {
            show: "Show window",
            quit: "Quit Rikkahub AgentX",
            tooltip: "Rikkahub AgentX",
        }
    } else {
        TrayStrings {
            show: "Show window",
            quit: "Quit Rikkahub AgentX",
            tooltip: "Rikkahub AgentX",
        }
    }
}

/// Reads the hide-on-close preference. `None` (unset) means default-on, so the
/// feature is active on first launch without the user having to opt in —
/// matching Discord / Telegram / WeChat convention.
fn minimize_to_tray_enabled(app: &AppHandle) -> bool {
    load_user_config(app).minimize_to_tray.unwrap_or(true)
}

/// Restore the main window from taskbar / tray: unminimize + show + focus.
/// Each call is a no-op when the window is already in that state.
fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// issue12: Renders a crisp tray icon for the current display scale. Windows sizes tray
/// icons at 16px x DPI scale (24px at 150%, 20px at 125%); feeding the 32px default window
/// icon makes the OS stretch it with a low-quality filter - visibly blurry next to other
/// apps. We decode the 256px master PNG and Lanczos-downscale it to the exact target size.
fn tray_icon_for_scale(scale: f64) -> Option<tauri::image::Image<'static>> {
    static MASTER_PNG: &[u8] = include_bytes!("../icons/128x128@2x.png");
    let target = ((16.0 * scale).round() as u32).clamp(16, 64);
    let master = image::load_from_memory_with_format(MASTER_PNG, image::ImageFormat::Png).ok()?;
    let resized = master
        .resize_exact(target, target, image::imageops::FilterType::Lanczos3)
        .into_rgba8();
    Some(tauri::image::Image::new_owned(resized.into_raw(), target, target))
}

/// Builds the system tray icon + menu. Failure is non-fatal: we log and move on
/// so the app still launches if the tray can't be created for some reason.
fn build_tray(app: &AppHandle) -> Result<(), String> {
    let strings = tray_strings();
    let show_item = MenuItem::with_id(app, "tray_show", strings.show, true, None::<&str>)
        .map_err(|e| format!("tray show item: {e}"))?;
    let quit_item = MenuItem::with_id(app, "tray_quit", strings.quit, true, None::<&str>)
        .map_err(|e| format!("tray quit item: {e}"))?;
    let menu = Menu::with_items(app, &[&show_item, &quit_item])
        .map_err(|e| format!("tray menu: {e}"))?;
    let scale = app
        .primary_monitor()
        .ok()
        .flatten()
        .map(|m| m.scale_factor())
        .unwrap_or(1.0);
    let icon = tray_icon_for_scale(scale)
        .or_else(|| app.default_window_icon().cloned())
        .ok_or_else(|| "tray icon unavailable".to_string())?;
    let _ = TrayIconBuilder::with_id("main-tray")
        .icon(icon)
        .tooltip(strings.tooltip)
        .menu(&menu)
        // Left-click is reserved for restoring the window (see on_tray_icon_event).
        // Without this, the default behavior would pop the menu on left-click and
        // our restore handler would never fire.
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "tray_show" => show_main_window(app),
            "tray_quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        })
        .build(app)
        .map_err(|e| format!("tray build: {e}"))?;
    Ok(())
}

#[tauri::command]
fn get_minimize_to_tray(app: AppHandle) -> bool {
    minimize_to_tray_enabled(&app)
}

#[tauri::command]
fn set_minimize_to_tray(app: AppHandle, enabled: bool) -> Result<(), String> {
    let _guard = lock_config_write();
    let mut cfg = load_user_config(&app);
    cfg.minimize_to_tray = Some(enabled);
    save_user_config(&app, &cfg)
}

fn verify_installer_checksum(installer: &Path) -> Result<(), String> {
    use sha2::{Digest, Sha256};
    let sum_path = PathBuf::from(format!("{}.sha256", installer.display()));
    let text = fs::read_to_string(&sum_path).map_err(|_| {
        "Installer is missing its checksum. Download the update again.".to_string()
    })?;
    let expected = text
        .split_whitespace()
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    if expected.len() != 64 || !expected.chars().all(|ch| ch.is_ascii_hexdigit()) {
        return Err("Installer checksum file is invalid".to_string());
    }
    let mut file = fs::File::open(installer).map_err(|err| format!("Failed to read installer: {err}"))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let read = file.read(&mut buf).map_err(|err| format!("Failed to read installer: {err}"))?;
        if read == 0 {
            break;
        }
        hasher.update(&buf[..read]);
    }
    let actual = hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    if actual != expected {
        return Err("Installer checksum does not match. Refusing to launch.".to_string());
    }
    Ok(())
}

/// Launches an installer .exe as a detached process so our shell exiting doesn't take it
/// down. Used by the in-app update flow: backend downloads the new installer to %TEMP%,
/// frontend calls this to launch it, then the user is prompted to close Rikkahub so the
/// NSIS installer's "close target app" check doesn't block.
///
/// We don't attach the child to the kill-on-close job object (that's only for the sidecar)
/// and we drop the `Child` handle without `wait()` so the installer process is fully
/// independent. After this returns Ok, the caller should immediately exit the app.
#[tauri::command]
fn launch_installer(path: String) -> Result<(), String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("Installer path is empty".to_string());
    }
    let installer_path = PathBuf::from(trimmed);
    if !installer_path.exists() {
        return Err(format!("Installer not found: {}", installer_path.display()));
    }
    // Sanity: only allow .exe so we don't accidentally run scripts the backend handed us.
    let ext_ok = installer_path
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.eq_ignore_ascii_case("exe"))
        .unwrap_or(false);
    if !ext_ok {
        return Err(format!("Refusing to launch non-exe: {}", installer_path.display()));
    }
    verify_installer_checksum(&installer_path)?;
    spawn_installer(&installer_path)
        .map(|_| ())
        .map_err(|e| format!("Failed to launch installer: {e}"))
}

/// Launch the installer as a detached process outside any Job Object the shell may be in.
///
/// The shell itself is not in the KILL_ON_JOB_CLOSE job created for the sidecar, so normal
/// launches are unaffected. However, if the shell was started inside an external job (IDE,
/// sandbox, process monitor), Windows inherits that job and would kill the installer when
/// the shell exits. CREATE_BREAKAWAY_FROM_JOB detaches it; if breakaway is disallowed, fall
/// back to a regular spawn.
///
/// Note: uses CreateProcess rather than ShellExecute("runas") because installMode=currentUser
/// has an asInvoker manifest and needs no UAC prompt. Switch to ShellExecuteW if installMode
/// ever changes to perMachine/both.
#[cfg(windows)]
fn spawn_installer(installer: &Path) -> std::io::Result<std::process::Child> {
    use std::os::windows::process::CommandExt;
    const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;
    std::process::Command::new(installer)
        .creation_flags(CREATE_BREAKAWAY_FROM_JOB)
        .spawn()
        .or_else(|_| std::process::Command::new(installer).creation_flags(0).spawn())
}

#[cfg(not(windows))]
fn spawn_installer(installer: &Path) -> std::io::Result<std::process::Child> {
    std::process::Command::new(installer).spawn()
}

/// Modal error dialog shown during startup when the sidecar can't come up. We use
/// `blocking_show` so the user actually sees it before `app.exit()` tears the process down.
fn show_startup_error(app: &AppHandle, message: &str) {
    eprintln!("[startup-error] {message}");
    app.dialog()
        .message(message)
        .kind(MessageDialogKind::Error)
        .title("Rikkahub AgentX Failed to Start")
        .blocking_show();
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // Single-instance plugin: clicking the desktop shortcut while Rikkahub is already
        // running just focuses the existing window instead of spawning a second shell whose
        // sidecar would EADDRINUSE-die and leave the user with a broken titlebar (see the
        // port-conflict scenario fixed in v1.0.1).
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_os::init())
        // Desktop notifications when AI is waiting for approval while the window is unfocused.
        .plugin(tauri_plugin_notification::init())
        // Persist window size, position, and maximized state across restarts.
        // Exclude VISIBLE: visibility is managed by the app (show when ready, hide to tray)
        // so restoring a hidden-in-tray state won't make the window vanish on next launch.
        // Exclude DECORATIONS: native titlebar is an app design choice, not user window state;
        // restoring a legacy decorations:false would hide minimize/maximize/close buttons.
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(
                    tauri_plugin_window_state::StateFlags::all()
                        & !tauri_plugin_window_state::StateFlags::VISIBLE
                        & !tauri_plugin_window_state::StateFlags::DECORATIONS,
                )
                .build(),
        )
        .manage(SidecarState::default())
        .invoke_handler(tauri::generate_handler![
            get_data_dir,
            set_data_dir,
            launch_installer,
            get_minimize_to_tray,
            set_minimize_to_tray,
        ])
        .setup(|app| {
            let handle = app.handle().clone();

            // Main window is created with visible:false in tauri.conf.json so window-state can
            // restore saved size/position/maximized state before showing — avoiding a visible
            // jump from default geometry to saved geometry on first frame.
            if let Some(window) = handle.get_webview_window("main") {
                let _ = window.show();
            }

            // Consume the installer data-dir handoff before spawn_sidecar (which calls
            // resolve_data_dir for RIKKAHUB_PC_DATA_DIR) so fresh installs use the chosen dir.
            consume_installer_data_dir_handoff(&handle);

            // Start the sidecar, then wait for it to print its `RIKKAHUB_PORT:<n>` marker. The
            // sidecar now picks its own port (8080 by default, walking up on conflict) and we
            // can't know which one until that line arrives. If the sidecar dies early — most
            // commonly EADDRINUSE because the whole candidate range is busy — show an error
            // dialog and quit; otherwise the webview would sit on a dead/orphan URL.
            let (port_rx, child_dead, fatal_message) = match spawn_sidecar(&handle) {
                Ok((child, dead, fatal, port_rx)) => {
                    if let Some(state) = handle.try_state::<SidecarState>() {
                        *state.child.lock().unwrap() = Some(child);
                    }
                    (port_rx, dead, fatal)
                }
                Err(err) => {
                    show_startup_error(&handle, &format!("Rikkahub AgentX backend failed to start:\n\n{err}"));
                    handle.exit(1);
                    return Ok(());
                }
            };

            // Move readiness wait off the setup main thread: the port marker usually arrives in
            // seconds, but antivirus or slow disks can delay it and would freeze the window.
            let wait_handle = handle.clone();
            thread::spawn(move || {
                let startup = match wait_for_sidecar_startup(port_rx, &child_dead, &fatal_message) {
                    Ok(startup) => startup,
                    Err(msg) => {
                        show_startup_error(&wait_handle, &msg);
                        wait_handle.exit(1);
                        return;
                    }
                };

                if let Some(state) = wait_handle.try_state::<SidecarState>() {
                    state.port.store(startup.port, Ordering::Relaxed);
                }

                wait_handle.emit("sidecar://ready", true).ok();

                // Port marker received = Bun.serve is listening. The window starts on the bundled
                // splash.html (local asset, no network needed) to avoid flashing a WebView2 error page.
                // Guard flags:
                //   __RIKKAHUB_APP__ + origin === final origin -> SPA is already loaded, leave it alone;
                //   __RIKKAHUB_RELAY__ / __RIKKAHUB_NAV__ -> relay or navigation already in progress;
                //   otherwise (splash, error page, old origin) -> navigate: splash goes to ui_entry
                //   (relay page on old origin when active), others go directly to ui_origin.
                // Retry 3x every 700ms in case an eval lands during a document transition.
                // splash.html matches the SPA's HydrateFallback pixel-for-pixel for a seamless launch.
                if let Some(window) = wait_handle.get_webview_window("main") {
                    let js = format!(
                        "(function(){{var e={e:?},f={f:?};try{{if(window.__RIKKAHUB_APP__&&location.origin===f)return;if(window.__RIKKAHUB_RELAY__||window.__RIKKAHUB_NAV__)return;window.__RIKKAHUB_NAV__=1;location.replace(window.__RIKKAHUB_SPLASH__?e:f)}}catch(x){{location.replace(f)}}}})()",
                        e = startup.ui_entry,
                        f = startup.ui_origin,
                    );
                    for _ in 0..3 {
                        let _ = window.eval(&js);
                        thread::sleep(Duration::from_millis(700));
                    }
                }
            });

            if let Err(err) = build_tray(&handle) {
                eprintln!("[tray] failed to build tray icon: {err}");
            }

            Ok(())
        })
        .on_window_event(|window, event| match event {
            WindowEvent::CloseRequested { api, .. } => {
                let app = window.app_handle();
                if minimize_to_tray_enabled(app) {
                    // Hide to tray instead of closing. The sidecar keeps running so
                    // SSE streams / tool calls survive. Real teardown happens via the
                    // tray "Quit" entry → app.exit(0) → ExitRequested below.
                    api.prevent_close();
                    if let Some(win) = app.get_webview_window("main") {
                        let _ = win.hide();
                    }
                } else {
                    // User opted out of tray: tear down the sidecar so the Bun process
                    // doesn't linger in the background.
                    if let Some(state) = app.try_state::<SidecarState>() {
                        shutdown_sidecar(&state);
                    }
                }
            }
            _ => {}
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app_handle, event| {
            if let RunEvent::ExitRequested { .. } = event {
                if let Some(state) = app_handle.try_state::<SidecarState>() {
                    shutdown_sidecar(&state);
                }
            }
        });
}
