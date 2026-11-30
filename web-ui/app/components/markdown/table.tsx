// markdown/table.tsx — Markdown table override component
//
// Overrides Streamdown built-in table to use copyTextToClipboard (with execCommand fallback
// for non-secure HTTP contexts) and serialize as plain-text TSV.
//
// Extract text from rendered DOM so streaming partial tables copy accurately as seen.

import * as React from "react";
import { Check, Copy } from "lucide-react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import { Button } from "~/components/ui/button";
import { copyTextToClipboard } from "~/lib/clipboard";
import { cn } from "~/lib/utils";

/** Serialize a <table> element to TSV (tab-separated cells, newline-separated rows). */
function tableToTsv(table: HTMLTableElement): string {
  const rows: string[] = [];
  for (const tr of Array.from(table.querySelectorAll("tr"))) {
    const cells = Array.from(tr.querySelectorAll("th, td")).map((cell) =>
      // Collapse in-cell newlines/tabs to spaces to preserve TSV structure.
      (cell.textContent ?? "").replace(/\s+/g, " ").trim(),
    );
    if (cells.length > 0) rows.push(cells.join("\t"));
  }
  return rows.join("\n");
}

type MarkdownTableProps = React.ComponentProps<"table">;

export function MarkdownTable({ children, className, ...props }: MarkdownTableProps) {
  const { t } = useTranslation("markdown");
  const tableRef = React.useRef<HTMLTableElement | null>(null);
  const [isCopied, setIsCopied] = React.useState(false);
  const timeoutRef = React.useRef<number>(0);

  const handleCopy = React.useCallback(async () => {
    const table = tableRef.current;
    if (!table || isCopied) return;
    try {
      await copyTextToClipboard(tableToTsv(table));
      setIsCopied(true);
      timeoutRef.current = window.setTimeout(() => setIsCopied(false), 2000);
    } catch {
      toast.error(t("code_block.clipboard_not_available"));
    }
  }, [isCopied, t]);

  React.useEffect(() => () => window.clearTimeout(timeoutRef.current), []);

  return (
    <div className="my-4 flex flex-col gap-1.5">
      <div className="flex items-center justify-end">
        <Button
          aria-label={t("table.copy")}
          title={t("table.copy")}
          className="code-block-icon-button"
          onClick={handleCopy}
          size="icon-xs"
          type="button"
          variant="ghost"
        >
          {isCopied ? <Check className="size-3.5 text-success" /> : <Copy className="size-3.5" />}
        </Button>
      </div>
      <div className="overflow-x-auto">
        {/* Remove inner my-4 so it does not double up with the outer wrapper margin */}
        <table ref={tableRef} className={cn("!my-0", className)} {...props}>
          {children}
        </table>
      </div>
    </div>
  );
}
