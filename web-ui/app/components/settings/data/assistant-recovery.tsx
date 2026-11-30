// components/settings/data/assistant-recovery.tsx — Data recovery card for conversations referencing deleted assistants.
// Scans on mount and only renders when missing assistants exist; recovery creates placeholder assistants so conversations become visible again.

import * as React from "react";
import { useTranslation } from "react-i18next";
import { History, Loader2 } from "lucide-react";
import { toast } from "sonner";

import { Button } from "~/components/ui/button";
import { Notice } from "~/components/ui/notice";
import api from "~/services/api";

interface MissingAssistant {
  assistantId: string;
  conversationCount: number;
}

export function AssistantRecoveryCard() {
  const { t } = useTranslation();
  // null = scanning; [] = scan complete with nothing missing -> render nothing.
  const [missing, setMissing] = React.useState<MissingAssistant[] | null>(null);
  const [recovering, setRecovering] = React.useState(false);

  const rescan = React.useCallback(() => {
    api
      .get<{ missing: MissingAssistant[] }>("data/assistant-recovery")
      .then((res) => setMissing(res.missing))
      .catch(() => setMissing([])); // Treat query failure as none missing: recovery is a fallback, avoid persistent errors
  }, []);

  React.useEffect(() => {
    rescan();
  }, [rescan]);

  if (missing === null || missing.length === 0) return null;

  const recover = async () => {
    setRecovering(true);
    try {
      const res = await api.post<{ recovered: number; missing: MissingAssistant[] }>("data/assistant-recovery");
      setMissing(res.missing);
      toast.success(t("settings:data.assistant_recovery_done", { count: res.recovered }));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("settings:data.assistant_recovery_failed"));
    } finally {
      setRecovering(false);
    }
  };

  return (
    <Notice tone="warning">
      <div className="font-medium">{t("settings:data.assistant_recovery_title")}</div>
      <p className="mt-1 text-[var(--ds-text-secondary)]">
        {t("settings:data.assistant_recovery_desc", { count: missing.length })}
      </p>
      <ul className="mt-1.5 space-y-0.5 font-mono text-xs text-[var(--ds-text-secondary)]">
        {missing.map((item) => (
          <li key={item.assistantId} className="break-all">
            {item.assistantId}
            <span className="ml-1.5 font-sans">
              {t("settings:data.assistant_recovery_conv_count", { count: item.conversationCount })}
            </span>
          </li>
        ))}
      </ul>
      <div className="mt-3 flex gap-2">
        <Button size="compact" disabled={recovering} onClick={() => void recover()}>
          {recovering ? <Loader2 className="animate-spin" /> : <History />}
          {t("settings:data.assistant_recovery_action")}
        </Button>
        <Button size="compact" variant="ghost" disabled={recovering} onClick={rescan}>
          {t("settings:data.assistant_recovery_rescan")}
        </Button>
      </div>
    </Notice>
  );
}
