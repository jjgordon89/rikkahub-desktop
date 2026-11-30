import * as React from "react";
import { useTranslation } from "react-i18next";
import { FolderTree } from "lucide-react";

import { Button } from "~/components/ui/button";
import { useOptionalWorkbench } from "~/components/workbench/workbench-context";
import { usePaneContainer } from "~/components/workspace/pane-container-context";
import { cn } from "~/lib/utils";
import { CHAT_CONTAINER } from "~/stores/container-tabs-store";
import { useWorkspaceStore } from "~/stores/workspace-store";

/** Files panel trigger (M3-5): shown only in workspace containers to toggle the Workbench workspace-files panel. */
export function WorkspaceFilesButton({ className }: { className?: string }) {
  const { t } = useTranslation();
  const workbench = useOptionalWorkbench();
  const container = usePaneContainer();
  const workspace = useWorkspaceStore((state) =>
    container === CHAT_CONTAINER
      ? undefined
      : state.workspaces.find((item) => item.id === container),
  );

  if (!workspace || !workbench) return null;

  const isOpen = workbench.panel?.type === "workspace-files"
    && workbench.panel.payload.workspaceId === workspace.id;

  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className={cn(
        "h-8 gap-1 rounded-full px-2.5 text-muted-foreground hover:text-foreground",
        isOpen && "text-foreground",
        className,
      )}
      title={t("workbench.files.title")}
      onClick={() => {
        if (isOpen) workbench.closePanel();
        else {
          workbench.openPanel({
            type: "workspace-files",
            title: workspace.name,
            payload: { workspaceId: workspace.id },
          });
        }
      }}
    >
      <FolderTree className="size-4" strokeWidth={1.75} />
    </Button>
  );
}
