import { useTranslation } from "react-i18next";

// Compaction boundary divider: exposes the model's memory boundary—messages above
// are summarized for the model, while messages below are verbatim. See lib/compaction.ts.
export function CompactionDivider() {
  const { t } = useTranslation("page");
  return (
    <div
      className="mx-auto flex w-full max-w-3xl items-center gap-3 px-4 py-3 text-muted-foreground text-xs"
      role="separator"
      aria-label={t("conversations.compaction_divider")}
    >
      <span className="h-px flex-1 bg-border" />
      <span className="shrink-0 select-none">{t("conversations.compaction_divider")}</span>
      <span className="h-px flex-1 bg-border" />
    </div>
  );
}
