import * as React from "react";
import { useTranslation } from "react-i18next";
import { FileDown, Image as ImageIcon, Loader2 } from "lucide-react";
import { toast } from "sonner";

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "~/components/ui/dialog";
import { Button } from "~/components/ui/button";
import { Switch } from "~/components/ui/switch";
import { ExportedImage } from "./exported-image";
import { captureNodeAsPng } from "~/lib/capture";
import { exportDataUrlFile, exportTextFile } from "~/lib/export-file";
import { convertMessagesToMarkdown, safeMarkdownFilename } from "~/lib/export-markdown";
import { cn } from "~/lib/utils";
import type { MessageDto } from "~/types";

// Exclude interactive code-block controls, elements marked data-export-ignore, and display:none nodes when exporting screenshots.
function exportImageFilter(node: Node): boolean {
  if (!(node instanceof HTMLElement)) return true;
  if (node.closest(".code-block-actions")) return false;
  if (node.dataset.exportIgnore === "true") return false;
  if (window.getComputedStyle(node).display === "none") return false;
  return true;
}

interface ShareExportDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  messages: MessageDto[];
  title: string;
}

export function ShareExportDialog({
  open,
  onOpenChange,
  messages,
  title,
}: ShareExportDialogProps) {
  const { t } = useTranslation("message");
  // Dual toggles (aligned with Android): includeReasoning controls reasoning in both Markdown and image exports;
  // expandReasoning only affects image card expansion and is disabled when includeReasoning is off.
  const [includeReasoning, setIncludeReasoning] = React.useState(true);
  const [expandReasoning, setExpandReasoning] = React.useState(false);
  const [exporting, setExporting] = React.useState(false);
  const [mdExporting, setMdExporting] = React.useState(false);
  const imageRef = React.useRef<HTMLDivElement>(null);

  const handleExportMarkdown = async () => {
    if (mdExporting) return;
    setMdExporting(true);
    const filename = safeMarkdownFilename(title || "conversation");
    try {
      // convertMessagesToMarkdown fetches and inlines images as base64, which may take a few seconds
      const content = await convertMessagesToMarkdown(messages, includeReasoning, title);
      // Desktop shell writes to disk with a reveal-in-folder toast; browser triggers a download.
      await exportTextFile(content, filename);
      onOpenChange(false);
    } catch (err) {
      toast.error(
        err instanceof Error
          ? err.message
          : t("chat_message.export_image_failed", "Export failed"),
      );
    } finally {
      setMdExporting(false);
    }
  };

  const handleExportImage = async () => {
    if (!imageRef.current || exporting) return;
    setExporting(true);
    // Export root inherits current theme variables and html.dark state so the exported image
    // matches what the user sees. Give Markdown/shiki a brief buffer before captureNodeAsPng.
    try {
      await new Promise((resolve) => setTimeout(resolve, 350));
      // Fallback background color from --background in case the root color-mix gradient fails to render.
      const backgroundFallback = getComputedStyle(document.documentElement)
        .getPropertyValue("--background")
        .trim();
      const dataUrl = await captureNodeAsPng(imageRef.current, {
        backgroundColor: backgroundFallback || undefined,
        filter: exportImageFilter,
      });
      const filename = safeMarkdownFilename(title || "conversation").replace(/\.md$/, ".png");
      // Same as Markdown: desktop writes to disk + reveal; browser triggers download.
      await exportDataUrlFile(dataUrl, filename);
      onOpenChange(false);
    } catch (err) {
      toast.error(
        err instanceof Error
          ? err.message
          : t("chat_message.export_image_failed", "Failed to export image"),
      );
    } finally {
      setExporting(false);
    }
  };

  return (
    <>
      {/* Offscreen render target for screenshot capture. Positioned off-viewport rather than display:none so html-to-image can measure layout. */}
      {open ? (
        <div
          aria-hidden
          style={{ position: "fixed", left: -99999, top: 0, pointerEvents: "none" }}
        >
          <ExportedImage
            ref={imageRef}
            title={title}
            messages={messages}
            includeReasoning={includeReasoning}
            expandReasoning={expandReasoning}
          />
        </div>
      ) : null}

      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{t("chat_message.share_dialog_title", "Share conversation")}</DialogTitle>
            <DialogDescription>
              {t("chat_message.share_dialog_desc", "Choose export format", {
                count: messages.length,
              })}
            </DialogDescription>
          </DialogHeader>

          <div className="flex flex-col gap-3 py-2">
            {/* Global toggle: controls reasoning sections in both Markdown and image exports. */}
            <div className="flex items-center justify-between rounded-lg border p-3">
              <span className="text-sm font-medium">
                {t("chat_message.include_reasoning", "Include reasoning")}
              </span>
              <Switch
                checked={includeReasoning}
                onCheckedChange={setIncludeReasoning}
              />
            </div>

            <Button
              variant="outline"
              className="justify-start"
              onClick={handleExportMarkdown}
              disabled={mdExporting}
            >
              {mdExporting ? (
                <Loader2 className="size-4 animate-spin" />
              ) : (
                <FileDown className="size-4" />
              )}
              {t("chat_message.export_markdown", "Export as Markdown")}
            </Button>

            <div className="rounded-lg border p-3">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2 text-sm font-medium">
                  <ImageIcon className="size-4" />
                  {t("chat_message.export_image", "Export as image")}
                </div>
                <label
                  className={cn(
                    "flex items-center gap-2 text-sm text-muted-foreground",
                    !includeReasoning && "pointer-events-none opacity-50",
                  )}
                >
                  {t("chat_message.expand_reasoning", "Expand reasoning")}
                  <Switch
                    checked={expandReasoning}
                    onCheckedChange={setExpandReasoning}
                    disabled={!includeReasoning}
                  />
                </label>
              </div>
              <Button className="mt-3 w-full" onClick={handleExportImage} disabled={exporting}>
                {exporting ? (
                  <Loader2 className="size-4 animate-spin" />
                ) : (
                  <ImageIcon className="size-4" />
                )}
                {exporting
                  ? t("chat_message.exporting_image", "Generating image...")
                  : t("chat_message.export_image_btn", "Export image")}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
