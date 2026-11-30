// components/settings/stats.tsx — Stats & Logs > Statistics

import { useTranslation } from "react-i18next";
import { Loader2 } from "lucide-react";
import { SettingsGroup, SettingsRows, SettingsStack } from "~/components/settings/shared";

export interface StatsPayload {
  totals: {
    conversations: number;
    messages: number;
    userMessages: number;
    assistantMessages: number;
    characters: number;
    inputTokens: number;
    outputTokens: number;
    cachedTokens?: number;
    reportedInputTokens?: number;
    launchCount: number;
    requests: number;
    failedRequests: number;
  };
  daily: Array<{ date: string; messages: number; conversations: number; characters: number }>;
  models: Array<{ id: string; name?: string; providerName?: string; count: number }>;
  requestGroups?: Array<{ name: string; ok: number; failed: number }>;
  providers: Array<{ name: string; ok: number; failed: number }>;
}

// Abbreviate large numbers with k/M/B (exact value in hover title); keep < 10,000 verbatim.
function compactNumber(value: number) {
  if (!Number.isFinite(value)) return "0";
  const abs = Math.abs(value);
  const trim = (scaled: number, unit: string) => {
    const text = scaled.toFixed(1);
    return `${text.endsWith(".0") ? text.slice(0, -2) : text}${unit}`;
  };
  if (abs >= 1e9) return trim(value / 1e9, "B");
  if (abs >= 1e6) return trim(value / 1e6, "M");
  if (abs >= 1e4) return trim(value / 1e3, "k");
  return value.toLocaleString();
}

const STAT_ROW = "flex items-center justify-between gap-3 py-2 text-sm";
const STAT_EMPTY = "py-2 text-sm text-[var(--ds-text-secondary)]";

export function StatsSection({ stats }: { stats: StatsPayload | null }) {
  const { t } = useTranslation();
  if (!stats) {
    return (
      <div className="flex h-64 items-center justify-center text-muted-foreground">
        <Loader2 className="mr-2 size-4 animate-spin" />
        {t("settings:stats.loading")}
      </div>
    );
  }
  const dailyByDate = new Map(stats.daily.map((item) => [item.date, item]));
  const today = new Date();
  const start = new Date(today);
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - start.getDay() - 52 * 7);
  const activeCounts = stats.daily
    .map((item) => item.messages)
    .filter((count) => count > 0)
    .sort((a, b) => a - b);
  const quantile = (ratio: number, fallback: number) =>
    activeCounts[Math.floor(activeCounts.length * ratio)] ?? fallback;
  const q1 = quantile(0.25, 1);
  const q2 = quantile(0.5, 2);
  const q3 = quantile(0.75, 3);
  const formatKey = (date: Date) =>
    `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  const heatmapWeeks = Array.from({ length: 53 }, (_, weekIndex) =>
    Array.from({ length: 7 }, (_, dayIndex) => {
      const date = new Date(start);
      date.setDate(start.getDate() + weekIndex * 7 + dayIndex);
      const key = formatKey(date);
      const item = dailyByDate.get(key);
      const isFuture = date > today;
      const count = isFuture ? 0 : (item?.messages ?? 0);
      const level = isFuture
        ? -1
        : count === 0
          ? 0
          : count <= q1
            ? 1
            : count <= q2
              ? 2
              : count <= q3
                ? 3
                : 4;
      return { key, date, count, level };
    }),
  );
  const monthLabels = heatmapWeeks.map((week) => {
    const firstOfMonth = week.find((day) => day.date.getDate() === 1);
    if (!firstOfMonth) return "";
    return firstOfMonth.date.getMonth() === 0
      ? String(firstOfMonth.date.getFullYear())
      : firstOfMonth.date.toLocaleString(undefined, { month: "short" });
  });
  // Use foreground-derived tint for empty heatmap cells instead of bg-muted so cells stay visible on cardless surfaces.
  const heatmapClass = (level: number) => {
    if (level < 0) return "bg-[var(--ds-on-surface)]";
    if (level === 0) return "bg-[var(--ds-on-surface-active)]";
    return ["bg-primary/25", "bg-primary/45", "bg-primary/70", "bg-primary"][level - 1];
  };
  return (
    <>
      <SettingsStack>
      {/* Metrics bar: five cells separated by vertical dividers instead of five cards. */}
      <div className="grid grid-cols-2 gap-y-4 md:grid-cols-5 md:divide-x md:divide-[var(--ds-divider)]">
        {[
          // Five metrics in order: launches, messages, input tokens, output tokens, and cache hit rate.
          {
            label: t("settings:stats.t_launches"),
            value: compactNumber(stats.totals.launchCount),
            full: stats.totals.launchCount.toLocaleString(),
          },
          {
            label: t("settings:stats.t_messages"),
            value: compactNumber(stats.totals.messages),
            full: stats.totals.messages.toLocaleString(),
          },
          {
            label: t("settings:stats.t_input_tokens"),
            value: compactNumber(stats.totals.inputTokens),
            // Hover tooltip notes that displayed values include local estimates.
            full: t("settings:stats.t_input_tokens_tip", {
              input: stats.totals.inputTokens.toLocaleString(),
            }),
          },
          {
            label: t("settings:stats.t_output_tokens"),
            value: compactNumber(stats.totals.outputTokens),
            full: stats.totals.outputTokens.toLocaleString(),
          },
          {
            // Global cache hit rate: denominator uses provider-reported input tokens only (excluding local estimates).
            label: t("settings:stats.t_cache_hit_rate"),
            value: (() => {
              const cached = stats.totals.cachedTokens ?? 0;
              const denominator = stats.totals.reportedInputTokens ?? 0;
              return denominator > 0
                ? `${Math.min(100, (cached / denominator) * 100).toFixed(2)}%`
                : t("settings:common.none_dash");
            })(),
            // Hover tooltip notes that hit-rate denominator uses provider-reported tokens only.
            full: t("settings:stats.t_cache_hit_rate_tip", {
              cached: (stats.totals.cachedTokens ?? 0).toLocaleString(),
              reported: (stats.totals.reportedInputTokens ?? 0).toLocaleString(),
            }),
          },
        ].map(({ label, value, full }) => (
          <div key={label} className="min-w-0 md:px-4 md:first:pl-0" title={full}>
            <div className="truncate text-xs text-[var(--ds-text-secondary)]">{label}</div>
            <div className="mt-1.5 text-2xl font-semibold tabular-nums">{value}</div>
          </div>
        ))}
      </div>
      <SettingsGroup title={t("settings:stats.heatmap")}>
        <div className="pt-2 pb-1">
          {/* Compact 16px weekday label column + tight gap so the grid aligns closely with the section title. */}
          <div className="grid w-full grid-cols-[16px_minmax(0,1fr)] gap-x-1.5 pr-px">
            <div />
            <div
              className="grid gap-[3px]"
              style={{ gridTemplateColumns: "repeat(53, minmax(0, 1fr))" }}
            >
              {monthLabels.map((label, index) => (
                <div
                  key={`${label}-${index}`}
                  className="h-5 overflow-visible whitespace-nowrap text-mini text-muted-foreground"
                >
                  {label}
                </div>
              ))}
            </div>
            <div
              className="grid gap-[3px] pt-[2px]"
              style={{ gridTemplateRows: "repeat(7, minmax(0, 1fr))" }}
            >
              {[
                "",
                t("settings:stats.day_mon"),
                "",
                t("settings:stats.day_wed"),
                "",
                t("settings:stats.day_fri"),
                "",
              ].map((label, index) => (
                <div
                  key={`${label}-${index}`}
                  className="flex items-center justify-end text-mini leading-none text-muted-foreground"
                >
                  {label}
                </div>
              ))}
            </div>
            <div
              className="grid gap-[3px] pt-[2px]"
              style={{ gridTemplateColumns: "repeat(53, minmax(0, 1fr))" }}
            >
              {heatmapWeeks.map((week, weekIndex) => (
                <div
                  key={weekIndex}
                  className="grid gap-[3px]"
                  style={{ gridTemplateRows: "repeat(7, auto)" }}
                >
                  {week.map((day) => (
                    <div
                      key={day.key}
                      title={t("settings:stats.day_count", { date: day.key, count: day.count })}
                      className={`aspect-square w-full rounded-[3px] ${heatmapClass(day.level)}`}
                    />
                  ))}
                </div>
              ))}
            </div>
          </div>
        </div>
        <div className="mt-3 flex items-center justify-end gap-1 text-mini text-muted-foreground">
          <span>{t("settings:stats.less")}</span>
          {[0, 1, 2, 3, 4].map((level) => (
            <span key={level} className={`size-[12px] rounded-[4px] ${heatmapClass(level)}`} />
          ))}
          <span>{t("settings:stats.more")}</span>
        </div>
        {stats.daily.length === 0 ? (
          <div className="mt-3 text-xs text-[var(--ds-text-secondary)]">
            {t("settings:stats.heatmap_empty")}
          </div>
        ) : null}
      </SettingsGroup>
      <div className="grid gap-8 md:grid-cols-2">
        <SettingsGroup title={t("settings:stats.model_usage")}>
          {/* Show all entries (scroll within group if long) so lower-ranked models/providers remain inspectable. */}
          <SettingsRows className="max-h-80 overflow-y-auto">
            {stats.models.map((item) => (
              <div key={item.id} className={STAT_ROW}>
                <span className="truncate">
                  {[item.providerName, item.name || item.id].filter(Boolean).join(" / ")}
                </span>
                <span className="shrink-0 tabular-nums text-[var(--ds-text-secondary)]">{item.count}</span>
              </div>
            ))}
            {stats.models.length === 0 ? (
              <div className={STAT_EMPTY}>{t("settings:stats.no_models")}</div>
            ) : null}
          </SettingsRows>
        </SettingsGroup>
        <div className="space-y-6">
        <SettingsGroup title={t("settings:stats.request_groups")}>
          <SettingsRows>
            {(stats.requestGroups ?? []).map((item) => (
              <div key={item.name} className={STAT_ROW}>
                <span className="truncate">{item.name}</span>
                <span className="shrink-0 tabular-nums text-[var(--ds-text-secondary)]">
                  {t("settings:stats.ok_failed", { ok: item.ok, failed: item.failed })}
                </span>
              </div>
            ))}
            {(stats.requestGroups ?? []).length === 0 ? (
              <div className={STAT_EMPTY}>{t("settings:stats.no_groups")}</div>
            ) : null}
          </SettingsRows>
        </SettingsGroup>
        <SettingsGroup title={t("settings:stats.provider_requests")}>
          <SettingsRows className="max-h-80 overflow-y-auto">
            {stats.providers.map((item) => (
              <div key={item.name} className={STAT_ROW}>
                <span className="truncate">{item.name}</span>
                <span className="shrink-0 tabular-nums text-[var(--ds-text-secondary)]">
                  {t("settings:stats.ok_failed", { ok: item.ok, failed: item.failed })}
                </span>
              </div>
            ))}
            {stats.providers.length === 0 ? (
              <div className={STAT_EMPTY}>{t("settings:stats.no_provider_requests")}</div>
            ) : null}
          </SettingsRows>
        </SettingsGroup>
        </div>
      </div>
      </SettingsStack>
    </>
  );
}
