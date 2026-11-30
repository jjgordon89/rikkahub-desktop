// Full-window file drop zone for the chat page.
// Listens on window for dragenter/dragover/dragleave/drop, reuses the shared upload pipeline,
// and uses dragDepthRef to avoid overlay flicker when crossing child elements.
import * as React from "react";
import { UploadCloud } from "lucide-react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import { useChatInputStore } from "~/stores";
import { hasFilesInDataTransfer, uploadFilesToDraft } from "~/lib/upload";

interface GlobalDropZoneProps {
  // Current draft key (null when no conversation is selected)
  draftKey: string | null;
  // Disabled while conversation is loading or errored (matching chat input)
  disabled: boolean;
}

export function GlobalDropZone({ draftKey, disabled }: GlobalDropZoneProps) {
  const { t } = useTranslation("input");
  const uploading = useChatInputStore((state) => state.uploading);
  const addParts = useChatInputStore((state) => state.addParts);
  const [active, setActive] = React.useState(false);
  const dragDepthRef = React.useRef(0);

  React.useEffect(() => {
    // Whether drops can be accepted (allowed while generating so users can prepare next turn's files).
    const canAccept = () => draftKey !== null && !disabled && !uploading;

    const onDragEnter = (event: DragEvent) => {
      if (!canAccept() || !hasFilesInDataTransfer(event.dataTransfer)) return;
      event.preventDefault();
      dragDepthRef.current += 1;
      setActive(true);
    };

    const onDragOver = (event: DragEvent) => {
      if (!canAccept() || !hasFilesInDataTransfer(event.dataTransfer)) return;
      // preventDefault is required so the browser/WebView2 doesn't navigate to the dropped file
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
      setActive(true);
    };

    const onDragLeave = (event: DragEvent) => {
      // Do not inspect dataTransfer here: Chromium clears dataTransfer.items on dragleave.
      // Just decrement the depth counter paired with dragenter.
      event.preventDefault();
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
      if (dragDepthRef.current === 0) {
        setActive(false);
      }
    };

    const onDrop = async (event: DragEvent) => {
      if (!hasFilesInDataTransfer(event.dataTransfer)) return;
      event.preventDefault();
      dragDepthRef.current = 0;
      setActive(false);
      const key = draftKey;
      if (!key || disabled || uploading) return;
      const result = await uploadFilesToDraft(event.dataTransfer?.files ?? null, (parts) =>
        addParts(key, parts),
      );
      if (result.error) toast.error(result.error);
    };

    window.addEventListener("dragenter", onDragEnter);
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("dragleave", onDragLeave);
    window.addEventListener("drop", onDrop);
    return () => {
      window.removeEventListener("dragenter", onDragEnter);
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("dragleave", onDragLeave);
      window.removeEventListener("drop", onDrop);
    };
  }, [addParts, disabled, draftKey, uploading]);

  React.useEffect(() => {
    // Reset overlay when leaving the page or when draftKey becomes null
    if (draftKey === null || disabled) {
      setActive(false);
      dragDepthRef.current = 0;
    }
  }, [draftKey, disabled]);

  if (!active) return null;

  return (
    <div className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center bg-background/70">
      <div className="flex flex-col items-center gap-3 rounded-3xl border-2 border-dashed border-primary/50 bg-card/95 px-12 py-10 text-center shadow-2xl">
        <UploadCloud className="size-12 text-primary" />
        <p className="text-base font-medium text-primary">
          {t("chat.drop_anywhere_to_upload")}
        </p>
      </div>
    </div>
  );
}
