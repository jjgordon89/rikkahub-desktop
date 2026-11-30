// Shared icon-only copy button wrapping copyTextToClipboard, copied checkmark feedback, and error toast.

import * as React from "react";
import { Check, Copy } from "lucide-react";
import { toast } from "sonner";

import { copyTextToClipboard } from "~/lib/clipboard";
import { cn } from "~/lib/utils";
import { Button } from "~/components/ui/button";

export function CopyButton({
  text,
  label,
  copiedLabel,
  className,
  iconClassName,
}: {
  /** Full raw text to copy (not truncated preview). */
  text: string;
  /** Accessible label and tooltip text (e.g. "Copy output"). */
  label: string;
  /** Tooltip text shown after copying. */
  copiedLabel: string;
  className?: string;
  iconClassName?: string;
}) {
  const [isCopied, setIsCopied] = React.useState(false);
  const timeoutRef = React.useRef<number>(0);

  const handleCopy = React.useCallback(async () => {
    if (isCopied) return;
    try {
      await copyTextToClipboard(text);
      setIsCopied(true);
      timeoutRef.current = window.setTimeout(() => setIsCopied(false), 2000);
    } catch {
      toast.error(label);
    }
  }, [text, isCopied, label]);

  React.useEffect(() => () => window.clearTimeout(timeoutRef.current), []);

  return (
    <Button
      aria-label={isCopied ? copiedLabel : label}
      title={isCopied ? copiedLabel : label}
      className={cn("size-6", className)}
      onClick={(event) => {
        event.stopPropagation();
        void handleCopy();
      }}
      size="icon-xs"
      type="button"
      variant="ghost"
    >
      {isCopied ? (
        <Check className={cn("size-3.5 text-success", iconClassName)} />
      ) : (
        <Copy className={cn("size-3.5", iconClassName)} />
      )}
    </Button>
  );
}
