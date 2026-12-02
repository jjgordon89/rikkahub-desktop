// components/settings/general.tsx — General (Profile / App) and Personalization (Appearance / Shortcuts) pages.
// All four share displaySetting and patch only their own modified fields via lib/settings-patch.

import * as React from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { AvatarCropper } from "~/components/avatar-cropper";
import { FontPickerPair } from "~/components/font-picker";
import { CHAT_CJK_OVERRIDE_FAMILY, UI_CJK_OVERRIDE_FAMILY } from "~/lib/font-chain";
import { KeybindingSettings } from "~/components/keybinding-settings";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Notice } from "~/components/ui/notice";
import { Slider } from "~/components/ui/slider";
import { patchDisplay, patchSettingsLocal, saveDisplayPatch } from "~/lib/settings-patch";
import api from "~/services/api";
import type { AssistantAvatar, Settings } from "~/types";
import {
  InlineEditText,
  SettingsField,
  SettingsGroup,
  SettingsRows,
  SettingsStack,
  SettingsSwitchRow,
  textValue,
} from "~/components/settings/shared";
import { isTauriEnvironment, isWindowsPlatform, getSystemInfo } from "~/lib/system-info";
import { extractErrorMessage } from "~/lib/error";

interface PageProps {
  settings: Settings;
  onSettings: (settings: Settings) => void;
}

interface AnalyticsStatus {
  enabled: boolean;
  preference: boolean | null;
  lockedByEnvironment: boolean;
}

// "Show reasoning" is omitted (always expanded while streaming); "Enter to send" is on the Shortcuts page.
const DISPLAY_TOGGLES = [
  ["showUserAvatar", "settings:general.opt.show_user_avatar"],
  ["showModelName", "settings:general.opt.show_model_name"],
  ["showModelIcon", "settings:general.opt.show_model_icon"],
  ["showAssistantBubble", "settings:general.opt.show_assistant_bubble"],
  ["showTokenUsage", "settings:general.opt.show_token_usage"],
  ["enableAutoScroll", "settings:general.opt.auto_scroll"],
] as const;

const FONT_PREVIEW_FALLBACK = '"Noto Sans SC", "Microsoft YaHei", ui-sans-serif, system-ui, sans-serif';

/** General > Profile: avatar + nickname stacked vertically for clean left alignment. */
export function ProfileSection({ settings }: PageProps) {
  const { t } = useTranslation();
  const display = settings.displaySetting;
  const nickname = textValue(display.userNickname);
  const saveNickname = async (userNickname: string) => {
    try {
      await saveDisplayPatch({ userNickname });
    } catch (error) {
      toast.error(extractErrorMessage(error, t("settings:common.save_failed")));
    }
  };

  return (
    <SettingsStack>
      <SettingsGroup title={t("settings:general.avatar")}>
        <div className="flex items-center gap-4 pt-1">
          <AvatarCropper
            value={display.userAvatar ?? { type: "dummy" }}
            fallbackName={nickname || t("settings:general.nickname")}
            onChange={(avatar: AssistantAvatar) => saveDisplayPatch({ userAvatar: avatar })}
            avatarClassName="size-16"
          />
        </div>
      </SettingsGroup>
      <SettingsGroup title={t("settings:general.nickname")}>
        <div className="pt-1">
          <InlineEditText
            value={nickname}
            placeholder={t("settings:general.nickname_unset")}
            ariaLabel={t("settings:general.nickname")}
            allowEmpty
            className="text-sm"
            onCommit={saveNickname}
          />
        </div>
      </SettingsGroup>
    </SettingsStack>
  );
}

/** General > App: chat display, terminal (Bash, Windows-only), and window behavior (desktop-only). */
export function AppSection({ settings }: PageProps) {
  const { t } = useTranslation();
  const shellPathId = React.useId();
  const display = settings.displaySetting;

  // --- Minimize to tray on close (desktop-only) ---
  // Stored in Rust-side user-config.json so the close handler can read it directly.
  // Disabled until async load finishes to avoid flashing a wrong toggle state.
  const tauri = isTauriEnvironment();
  const [minimizeToTray, setMinimizeToTray] = React.useState<boolean | null>(null);
  React.useEffect(() => {
    if (!tauri) return;
    let cancelled = false;
    void (async () => {
      try {
        const { invoke } = await import("@tauri-apps/api/core");
        const value = await invoke<boolean>("get_minimize_to_tray");
        if (!cancelled) setMinimizeToTray(value);
      } catch (err) {
        console.warn("[tray] get_minimize_to_tray failed", err);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [tauri]);

  // --- Terminal (Bash) path (Windows-only) ---
  // Stored in backend settings; submitted on blur/Enter and rolled back if backend validation fails.
  const [isWindows, setIsWindows] = React.useState(isWindowsPlatform());
  const [shellPath, setShellPath] = React.useState(settings.shellPath ?? "");
  const [shellBusy, setShellBusy] = React.useState(false);
  React.useEffect(() => {
    let cancelled = false;
    void getSystemInfo().then(() => {
      if (!cancelled) setIsWindows(isWindowsPlatform());
    });
    return () => {
      cancelled = true;
    };
  }, []);
  // Sync external/SSE updates back into the input when not editing.
  React.useEffect(() => {
    setShellPath(settings.shellPath ?? "");
  }, [settings.shellPath]);

  const [analytics, setAnalytics] = React.useState<AnalyticsStatus | null>(null);
  React.useEffect(() => {
    let cancelled = false;
    void api.get<AnalyticsStatus>("settings/analytics").then((status) => {
      if (!cancelled) setAnalytics(status);
    }).catch((err) => {
      if (!cancelled) toast.error(extractErrorMessage(err, t("settings:general.analytics_load_failed")));
    });
    return () => {
      cancelled = true;
    };
  }, [settings.analyticsEnabled, t]);

  const submitShellPath = async () => {
    const trimmed = shellPath.trim();
    if (trimmed === (settings.shellPath ?? "")) return; // No change
    setShellBusy(true);
    try {
      await api.post("settings/shell-path", { shellPath: trimmed });
      patchSettingsLocal({ shellPath: trimmed });
      toast.success(t("settings:general.shell_recheck_ok"));
    } catch (err) {
      setShellPath(settings.shellPath ?? ""); // Rollback
      toast.error(extractErrorMessage(err, t("settings:general.shell_path_invalid")));
    } finally {
      setShellBusy(false);
    }
  };

  return (
    <SettingsStack>
      <SettingsGroup title={t("settings:general.display_title")}>
        <SettingsRows>
          {DISPLAY_TOGGLES.map(([key, labelKey]) => (
            <SettingsSwitchRow
              key={key}
              label={t(labelKey)}
              checked={display[key] !== false}
              onCheckedChange={(checked) => patchDisplay({ [key]: checked })}
            />
          ))}
        </SettingsRows>
      </SettingsGroup>

      {isWindows && (
        <SettingsGroup
          title={t("settings:general.shell_title")}
          description={t("settings:general.shell_path_hint")}
          fields
        >
          <SettingsField label={t("settings:general.shell_path")} htmlFor={shellPathId}>
            <div className="flex items-center gap-2">
              <Input
                id={shellPathId}
                value={shellPath}
                disabled={shellBusy}
                placeholder={t("settings:general.shell_path_placeholder")}
                className="flex-1 font-mono text-xs"
                onChange={(event) => setShellPath(event.target.value)}
                onBlur={() => void submitShellPath()}
                onKeyDown={(event) => {
                  if (event.key === "Enter") void submitShellPath();
                }}
              />
              <Button
                type="button"
                variant="tertiary"
                size="compact"
                className="shrink-0"
                disabled={shellBusy}
                onClick={() => void submitShellPath()}
              >
                {t("settings:general.shell_recheck")}
              </Button>
            </div>
          </SettingsField>
        </SettingsGroup>
      )}

      <SettingsGroup title={t("settings:general.analytics_title")}>
        <SettingsRows>
          <SettingsSwitchRow
            label={t("settings:general.analytics")}
            description={t("settings:general.analytics_hint")}
            checked={analytics?.enabled === true}
            disabled={analytics == null || analytics.lockedByEnvironment}
            onCheckedChange={async (checked) => {
              const prev = analytics;
              setAnalytics(prev ? { ...prev, enabled: checked, preference: checked } : prev);
              try {
                const next = await api.post<AnalyticsStatus>("settings/analytics", { enabled: checked });
                setAnalytics(next);
                patchSettingsLocal({ analyticsEnabled: checked });
              } catch (err) {
                setAnalytics(prev);
                toast.error(extractErrorMessage(err, t("settings:general.analytics_save_failed")));
              }
            }}
          />
        </SettingsRows>
        {analytics?.lockedByEnvironment ? (
          <Notice className="mt-3">{t("settings:general.analytics_locked")}</Notice>
        ) : null}
      </SettingsGroup>

      {tauri && (
        <SettingsGroup title={t("settings:general.tray_title")} description={t("settings:general.tray_desc")}>
          <SettingsRows>
            <SettingsSwitchRow
              label={t("settings:general.minimize_to_tray")}
              description={t("settings:general.minimize_to_tray_hint")}
              checked={minimizeToTray === true}
              disabled={minimizeToTray === null}
              onCheckedChange={async (checked) => {
                // Optimistic update with rollback on failure; writes user-config.json via Tauri command.
                const prev = minimizeToTray;
                setMinimizeToTray(checked);
                try {
                  const { invoke } = await import("@tauri-apps/api/core");
                  await invoke("set_minimize_to_tray", { enabled: checked });
                } catch (err) {
                  setMinimizeToTray(prev);
                  toast.error(t("settings:common.save_failed"));
                  console.warn("[tray] set_minimize_to_tray failed", err);
                }
              }}
            />
          </SettingsRows>
        </SettingsGroup>
      )}
    </SettingsStack>
  );
}

/** Personalization > Appearance: fonts and font sizes. */
export function AppearanceSection({ settings }: PageProps) {
  const { t } = useTranslation();
  const display = settings.displaySetting;

  // Local mirror for UI font scale slider so dragging is immediate and commits on release.
  const uiFontSizeValue = display.uiFontSize ?? 1;
  const [uiFontSlider, setUiFontSlider] = React.useState(uiFontSizeValue);
  React.useEffect(() => {
    setUiFontSlider(uiFontSizeValue);
  }, [uiFontSizeValue]);

  return (
    <SettingsStack>
      <SettingsGroup title={t("settings:general.font_title")} fields>
        <div className="grid gap-5 md:grid-cols-2">
          <FontPickerPair
            label={t("settings:general.ui_font")}
            enValue={textValue(display.uiFontFamily)}
            cjkValue={textValue(display.uiFontFamilyCjk)}
            fallbackFamily={FONT_PREVIEW_FALLBACK}
            cjkOverrideFamily={UI_CJK_OVERRIDE_FAMILY}
            onChangeEn={(value, family) => patchDisplay({ uiFontFamily: value, uiFontFamilyCss: family })}
            onChangeCjk={(value, family) => patchDisplay({ uiFontFamilyCjk: value, uiFontFamilyCjkCss: family })}
          />
          {/* Preview fallback stays on default stack so changing UI font does not appear linked to chat font */}
          <FontPickerPair
            label={t("settings:general.chat_font")}
            enValue={textValue(display.chatFontFamily)}
            cjkValue={textValue(display.chatFontFamilyCjk)}
            fallbackFamily={FONT_PREVIEW_FALLBACK}
            cjkOverrideFamily={CHAT_CJK_OVERRIDE_FAMILY}
            onChangeEn={(value, family) => patchDisplay({ chatFontFamily: value, chatFontFamilyCss: family })}
            onChangeCjk={(value, family) =>
              patchDisplay({ chatFontFamilyCjk: value, chatFontFamilyCjkCss: family })
            }
          />
        </div>
        <SettingsField
          label={t("settings:general.ui_font_size")}
          hint={t("settings:general.ui_font_size_hint")}
          trailing={
            <>
              <span className="text-xs tabular-nums text-[var(--ds-text-secondary)]">
                {Math.round(uiFontSlider * 100)}%
              </span>
              <Button
                type="button"
                variant="ghost"
                size="compact"
                disabled={(display.uiFontSize ?? null) === null}
                onClick={() => patchDisplay({ uiFontSize: null })}
              >
                {t("settings:general.reset")}
              </Button>
            </>
          }
        >
          <Slider
            value={[uiFontSlider]}
            min={0.85}
            max={1.8}
            step={0.01}
            aria-label={t("settings:general.ui_font_size")}
            onValueChange={(value) => setUiFontSlider(value[0])}
            onValueCommit={(value) => {
              const next = value[0];
              // Treat 1.00 as default (store null) to match browser default root font size exactly.
              const normalized = Math.abs(next - 1) < 0.001 ? null : Number(next.toFixed(2));
              patchDisplay({ uiFontSize: normalized });
            }}
          />
        </SettingsField>
      </SettingsGroup>
    </SettingsStack>
  );
}

/** Personalization > Shortcuts: Enter-to-send + shortcut reference. */
export function ShortcutsSection({ settings }: PageProps) {
  const { t } = useTranslation();
  return (
    <KeybindingSettings
      leading={
        <SettingsSwitchRow
          label={t("settings:general.opt.send_on_enter")}
          description={t("settings:hotkeys.send_on_enter_desc")}
          checked={settings.displaySetting.sendOnEnter !== false}
          onCheckedChange={(checked) => patchDisplay({ sendOnEnter: checked })}
        />
      }
    />
  );
}
