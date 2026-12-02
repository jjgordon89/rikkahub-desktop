import * as React from "react";
import { useTranslation } from "react-i18next";
import { Check, ChevronDown, Shield, ShieldAlert, ShieldCheck } from "lucide-react";
import { toast } from "sonner";

import { Button } from "~/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu";
import { extractErrorMessage } from "~/lib/error";
import { cn } from "~/lib/utils";
import api from "~/services/api";
import { confirmDialog } from "~/stores/confirm-store";
import { usePaneContainer } from "~/components/workspace/pane-container-context";
import { CHAT_CONTAINER } from "~/stores/container-tabs-store";
import { useWorkspaceStore } from "~/stores/workspace-store";
import type { WorkspaceDto } from "~/types";

// Workspace permission level picker (persisted per workspace via PATCH workspaces/:id):
// - confirm_each: require approval for write/edit/bash (read auto-approved)
// - balanced (default): in-workspace writes auto-approved; dangerous commands & external writes require approval
// - full_access: all operations auto-approved without path restrictions (requires explicit confirm dialog)

type Preset = WorkspaceDto["permissionPreset"];

const PRESETS: Array<{ value: Preset; icon: typeof Shield }> = [
  { value: "confirm_each", icon: ShieldAlert },
  { value: "balanced", icon: Shield },
  { value: "full_access", icon: ShieldCheck },
];

export function WorkspacePermissionPicker({ className }: { className?: string }) {
  const { t } = useTranslation("input");
  const container = usePaneContainer();
  const workspace = useWorkspaceStore((state) =>
    container === CHAT_CONTAINER
      ? undefined
      : state.workspaces.find((item) => item.id === container),
  );
  const refresh = useWorkspaceStore((state) => state.refresh);
  const [saving, setSaving] = React.useState(false);

  if (!workspace) return null;

  const current = PRESETS.find((preset) => preset.value === workspace.permissionPreset) ?? PRESETS[1]!;
  const CurrentIcon = current.icon;

  const applyPreset = async (preset: Preset) => {
    if (preset === workspace.permissionPreset || saving) return;
    if (preset === "full_access") {
      const ok = await confirmDialog({
        title: t("workspace_permission.full_access_confirm_title"),
        description: t("workspace_permission.full_access_confirm_body"),
        confirmLabel: t("workspace_permission.full_access_confirm_action"),
        danger: true,
      });
      if (!ok) return;
    }
    setSaving(true);
    try {
      await api.patch<{ workspace: WorkspaceDto }>(`workspaces/${workspace.id}`, { permissionPreset: preset });
      await refresh();
      if (preset === "full_access") {
        toast.warning(t("workspace_permission.full_access_enabled_toast"));
      }
    } catch (err) {
      toast.error(extractErrorMessage(err, t("workspace_permission.save_failed")));
    } finally {
      setSaving(false);
    }
  };

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          // Permission pill: hides text/chevron in narrow split containers, keeping the shield icon.
          className={cn(
            "skill-pill h-8 shrink gap-1.5 whitespace-nowrap rounded-full bg-[var(--ds-pill-bg)] px-2.5 !text-[var(--ds-brand-primary)] @max-2xl/composer:size-8 @max-2xl/composer:gap-0 @max-2xl/composer:px-0",
            className,
          )}
          title={t(`workspace_permission.${current.value}`)}
        >
          <CurrentIcon className="size-4" strokeWidth={1.75} />
          <span className="min-w-0 truncate text-xs font-medium @max-2xl/composer:hidden">
            {t(`workspace_permission.${current.value}`)}
          </span>
          <ChevronDown className="size-3 opacity-60 @max-2xl/composer:hidden" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-72">
        {PRESETS.map(({ value, icon: Icon }) => (
          <DropdownMenuItem key={value} onSelect={() => void applyPreset(value)}>
            <Icon className="size-4" strokeWidth={1.75} />
            <div className="min-w-0 flex-1">
              <div className="text-sm">{t(`workspace_permission.${value}`)}</div>
              <div className="text-xs text-muted-foreground">{t(`workspace_permission.${value}_hint`)}</div>
            </div>
            {value === workspace.permissionPreset ? <Check className="size-4 text-primary" /> : null}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
