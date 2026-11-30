// components/settings/data/android-compat.tsx — Android DB schema registration: status query/cache,
// registration card, and pre-backup notice. Gated by ANDROID_COMPAT_CARD_ENABLED (currently off).

import * as React from "react";
import { useTranslation } from "react-i18next";
import { Loader2, Upload } from "lucide-react";
import { toast } from "sonner";
import { Button } from "~/components/ui/button";
import { Notice } from "~/components/ui/notice";
import { StatusBadge } from "~/components/ui/status-badge";
import i18n from "~/i18n";
import { appendWebAuthQuery } from "~/services/api";

export interface AndroidSchemaStatus {
  hasAndroidSchema: boolean;
  schemaInfo: { identityHash: string; version: number } | null;
  conversationCount: number;
}

// Since Topic 3 Batch 3 (T-1), PC bundles Android Room schema v24 so backups always include conversations.
// UI is hidden but kept intact with backend data/register-schema in case future schema upgrades need it.


export const ANDROID_COMPAT_CARD_ENABLED: boolean = false;

// Group-A flicker fix: cache last-known schemaStatus (memory + localStorage mirror).
// Seed first frame with cached value (stale-while-revalidate) and render nothing for unknown (null)
// on first visit instead of flashing an 'unregistered' badge/form before GET returns.


const SCHEMA_STATUS_MIRROR_KEY = "rikkahub.schema-status.mirror.v1";

let schemaStatusCache: AndroidSchemaStatus | null = (() => {
  if (typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(SCHEMA_STATUS_MIRROR_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return null;
    if (typeof (parsed as AndroidSchemaStatus).hasAndroidSchema !== "boolean") return null;
    return parsed as AndroidSchemaStatus;
  } catch {
    return null;
  }
})();

function rememberSchemaStatus(status: AndroidSchemaStatus): void {
  schemaStatusCache = status;
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(SCHEMA_STATUS_MIRROR_KEY, JSON.stringify(status));
  } catch {
    /* Best-effort cache; ignore failures */
  }
}

/** Query export status (conversation count + schema registered); returns null on non-2xx. */
export async function fetchSchemaStatus(): Promise<AndroidSchemaStatus | null> {
  const res = await fetch(appendWebAuthQuery("/api/data/export/status"));
  return res.ok ? ((await res.json()) as AndroidSchemaStatus) : null;
}

/** Cache-seeded write-through hook so all setStatus call sites update cache for zero-flicker revisits. */
export function useSchemaStatus() {
  const [status, setStatus] = React.useState<AndroidSchemaStatus | null>(schemaStatusCache);
  React.useEffect(() => {
    fetchSchemaStatus()
      .then((next) => {
        if (next) setStatus(next);
      })
      .catch(() => {
        // Keep cached value on query failure; refresh on next mount or pre-export.
      });
  }, []);
  React.useEffect(() => {
    if (status) rememberSchemaStatus(status);
  }, [status]);
  return [status, setStatus] as const;
}

// Only warn when compat card is enabled; exports use the bundled schema when no cached DB exists.

export async function warnIfNoSchema(): Promise<void> {
  if (!ANDROID_COMPAT_CARD_ENABLED) return;
  try {
    const status = await fetchSchemaStatus();
    if (status && !status.hasAndroidSchema && status.conversationCount > 0) {
      toast(i18n.t("settings:data.no_schema_warn"), { duration: 6000 });
    }
  } catch {
    /* Best-effort notice: status query failure does not block backup */
  }
}

export function AndroidCompatCard({
  schemaStatus,
  onSchemaStatus,
}: {
  schemaStatus: AndroidSchemaStatus | null;
  onSchemaStatus: React.Dispatch<React.SetStateAction<AndroidSchemaStatus | null>>;
}) {
  const { t } = useTranslation();
  const schemaInputRef = React.useRef<HTMLInputElement>(null);
  const [registeringSchema, setRegisteringSchema] = React.useState(false);
  const [schemaExpanded, setSchemaExpanded] = React.useState(false);

  const handleRegisterSchema = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setRegisteringSchema(true);
    try {
      const formData = new FormData();
      formData.append("file", file);
      const res = await fetch(appendWebAuthQuery("/api/data/register-schema"), {
        method: "POST",
        body: formData,
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || t("settings:data.register_failed"));
      onSchemaStatus((prev) =>
        prev
          ? { ...prev, hasAndroidSchema: true, schemaInfo: data.schemaInfo }
          : { hasAndroidSchema: true, schemaInfo: data.schemaInfo, conversationCount: 0 },
      );
      toast.success(
        t("settings:data.register_ok", {
          version: data.schemaInfo.version,
          hash: data.schemaInfo.identityHash.slice(0, 8),
        }),
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("settings:data.register_failed"));
    } finally {
      setRegisteringSchema(false);
    }
  };

  return (
    <div className="mb-4 rounded-lg border p-4">
      <div
        className="flex items-center gap-2 cursor-pointer"
        onClick={() => schemaStatus?.hasAndroidSchema && setSchemaExpanded(!schemaExpanded)}
      >
        <div className="text-sm font-medium">{t("settings:data.android_compat")}</div>
        {/* Render no badge while schemaStatus is null (unknown) instead of showing unregistered */}
        {schemaStatus &&
          (schemaStatus.hasAndroidSchema ? (
            <StatusBadge tone="success">{t("settings:data.ready")}</StatusBadge>
          ) : (
            <StatusBadge tone="warning">{t("settings:data.unregistered")}</StatusBadge>
          ))}
        {schemaStatus?.hasAndroidSchema && (
          <span className="ml-auto text-xs text-muted-foreground">
            {schemaExpanded ? t("settings:data.collapse") : t("settings:data.expand")}
          </span>
        )}
      </div>
      {schemaStatus?.hasAndroidSchema && !schemaExpanded && (
        <div className="mt-2 text-xs text-muted-foreground">
          {t("settings:data.compat_summary", {
            version: schemaStatus.schemaInfo?.version,
            hash: schemaStatus.schemaInfo?.identityHash.slice(0, 8),
          })}
        </div>
      )}
      {schemaStatus && (!schemaStatus.hasAndroidSchema || schemaExpanded) && (
        <div className="mt-2 space-y-2">
          {!schemaStatus?.hasAndroidSchema && (
            <div
              className="text-xs text-muted-foreground"
              dangerouslySetInnerHTML={{ __html: t("settings:data.unregistered_warn") }}
            />
          )}
          {schemaStatus?.hasAndroidSchema && (
            <div className="text-xs text-muted-foreground">
              {t("settings:data.current_format", {
                version: schemaStatus.schemaInfo?.version,
                hash: schemaStatus.schemaInfo?.identityHash.slice(0, 8),
              })}
            </div>
          )}
          <Notice tone="warning" className="block">
            <div className="font-medium">
              {schemaStatus?.hasAndroidSchema
                ? t("settings:data.update_format")
                : t("settings:data.how_to_register")}
            </div>
            <ol className="mt-1.5 list-inside list-decimal space-y-1 text-[var(--ds-text-secondary)]">
              <li>{t("settings:data.step1")}</li>
              <li>{t("settings:data.step2")}</li>
              <li>{t("settings:data.step3")}</li>
            </ol>
            <div className="mt-2 font-semibold">
              {t("settings:data.register_note")}
            </div>
            <Button
              variant="tertiary"
              size="compact"
              className="mt-3"
              onClick={() => schemaInputRef.current?.click()}
              disabled={registeringSchema}
            >
              {registeringSchema ? <Loader2 className="animate-spin" /> : <Upload />}
              {t("settings:data.upload_phone_backup")}
            </Button>
            <input
              ref={schemaInputRef}
              className="sr-only"
              type="file"
              accept="application/zip,.zip"
              onChange={(e) => void handleRegisterSchema(e)}
            />
          </Notice>
        </div>
      )}
    </div>
  );
}
