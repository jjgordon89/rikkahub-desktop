fn main() {
    // Explicitly declare custom app commands so Tauri generates ACL permissions
    // (<crate>:allow-<command>), allowing the remote-URL webview (loaded from
    // http://localhost:8080) to invoke them via capabilities. Plain tauri_build::build()
    // does not scan #[tauri::command], so commands like launch_installer would be denied.
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(
            tauri_build::AppManifest::new().commands(&[
            "get_data_dir",
            "set_data_dir",
            "launch_installer",
            "get_minimize_to_tray",
            "set_minimize_to_tray",
        ]),
        ),
    )
    .expect("tauri build failed");
}
