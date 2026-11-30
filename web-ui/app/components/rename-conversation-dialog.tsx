import * as React from "react";
import { useTranslation } from "react-i18next";

import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";

interface RenameConversationDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  currentTitle: string;
  onConfirm: (newTitle: string) => void;
}

// In-app conversation rename dialog replacing window.prompt (whose native WebView2 title
// cannot be customized). Pre-fills and selects the current title on open; Enter submits, Esc cancels.
export function RenameConversationDialog({
  open,
  onOpenChange,
  currentTitle,
  onConfirm,
}: RenameConversationDialogProps) {
  const { t } = useTranslation();
  const [value, setValue] = React.useState(currentTitle);

  // Reset input to current title whenever opened (same Dialog instance serves multiple conversations)
  React.useEffect(() => {
    if (open) setValue(currentTitle);
  }, [open, currentTitle]);

  const trimmed = value.trim();
  const canSubmit = trimmed.length > 0 && trimmed !== currentTitle.trim();

  const handleSubmit = () => {
    if (!canSubmit) return;
    onConfirm(trimmed);
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{t("conversation_sidebar.edit_title")}</DialogTitle>
        </DialogHeader>
        <Input
          value={value}
          onChange={(event) => setValue(event.target.value)}
          onFocus={(event) => event.currentTarget.select()}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              handleSubmit();
            }
          }}
          placeholder={t("conversation_sidebar.edit_title_prompt")}
          autoFocus
        />
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            {t("conversation_sidebar.cancel")}
          </Button>
          <Button onClick={handleSubmit} disabled={!canSubmit}>
            {t("conversation_sidebar.save")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
