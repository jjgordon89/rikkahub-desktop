// components/message/deny-reason-dialog.tsx — Tool approval deny-reason dialog.
//
// Replaces native window.prompt with an in-app Dialog + Textarea.
// Empty reason submits a plain denial; Esc/Cancel aborts without calling onConfirm.
import * as React from "react";
import { useTranslation } from "react-i18next";

import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "~/components/ui/dialog";
import { Textarea } from "~/components/ui/textarea";

interface DenyReasonDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Confirm denial with optional reason (may be empty string). */
  onConfirm: (reason: string) => void;
}

export function DenyReasonDialog({ open, onOpenChange, onConfirm }: DenyReasonDialogProps) {
  const { t } = useTranslation("message");
  const [reason, setReason] = React.useState("");

  // Reset input each time the dialog opens
  React.useEffect(() => {
    if (open) setReason("");
  }, [open]);

  const handleConfirm = () => {
    onConfirm(reason);
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{t("tool_part.deny_dialog_title")}</DialogTitle>
          <DialogDescription>{t("tool_part.deny_dialog_desc")}</DialogDescription>
        </DialogHeader>
        <Textarea
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          placeholder={t("tool_part.deny_dialog_placeholder")}
          className="min-h-24"
          autoFocus
        />
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            {t("tool_part.deny_dialog_cancel")}
          </Button>
          <Button variant="destructive" onClick={handleConfirm}>
            {t("tool_part.deny_dialog_confirm")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
