// components/input/voice-mode-banner.tsx — Hands-free voice mode status banner.
// Centered glass pill above the input area (above queue panel), driven by the voice-mode singleton.
// Shows animated bars when listening, pulsing rings when speaking, and red retry on error.

import * as React from "react";
import { useTranslation } from "react-i18next";
import { RotateCcw, X } from "lucide-react";

import { cn } from "~/lib/utils";
import { useVoiceModeState } from "~/lib/voice/voice-mode";

interface VoiceModeBannerProps {
  onEnd: () => void;
  onRetry: () => void;
}

/** Listening waveform: five staggered animated bars. */
function VoiceWave({ className }: { className?: string }) {
  return (
    <span className={cn("flex h-4 items-center gap-[3px]", className)} aria-hidden>
      {[0, 1, 2, 3, 4].map((i) => (
        <span key={i} className="vm-wave-bar" style={{ animationDelay: `${i * 0.12}s` }} />
      ))}
    </span>
  );
}

/** Speaking rings: two expanding soft brand-colored ripples. */
function SpeakRipple() {
  return (
    <span className="relative flex size-4 items-center justify-center" aria-hidden>
      <span className="vm-ripple" />
      <span className="vm-ripple" style={{ animationDelay: "0.6s" }} />
      <span className="size-1.5 rounded-full bg-[var(--ds-brand-primary)]" />
    </span>
  );
}

export const VoiceModeBanner = React.memo(function VoiceModeBanner({ onEnd, onRetry }: VoiceModeBannerProps) {
  const { t } = useTranslation("input");
  const state = useVoiceModeState();
  const { phase } = state;

  const subtitle =
    phase === "error"
      ? state.error === "mic_insecure_context"
        ? t("asr.insecure_context")
        : t("voice.error_title")
      : phase === "connecting"
        ? t("voice.connecting")
        : phase === "listening"
          ? t("voice.listening")
          : phase === "transcribing"
            ? t("voice.transcribing")
            : phase === "speaking"
              ? t("voice.speaking")
              : "";

  // Phase color: subtle accent hint while keeping the body monochrome.
  const accent =
    phase === "listening"
      ? "text-emerald-500"
      : phase === "speaking"
        ? "text-[var(--ds-brand-primary)]"
        : phase === "error"
          ? "text-destructive"
          : "text-muted-foreground";

  return (
    <div className="mb-2 flex justify-center" data-testid="voice-mode-banner">
      <div className="ds-inset-overlay vm-pill relative flex items-center gap-3 rounded-full border border-white/10 px-4 py-2 shadow-[0_8px_30px_rgb(0,0,0,0.12)]">
        {/* Phase indicator: listening=bars, speaking=rings, transcribing/connecting=pulse dot, error=red dot. */}
        <span className={cn("flex shrink-0 items-center", accent)}>
          {phase === "listening" ? (
            <VoiceWave />
          ) : phase === "speaking" ? (
            <SpeakRipple />
          ) : (
            <span
              className={cn(
                "size-1.5 rounded-full",
                phase === "error" ? "bg-destructive" : "bg-current vm-breathe",
              )}
            />
          )}
        </span>

        <div className="flex min-w-0 flex-col">
          <span className="text-[13px] font-medium leading-4 text-foreground/90">{subtitle}</span>
          {state.transcript ? (
            <span className="mt-0.5 line-clamp-1 text-[12px] leading-4 text-muted-foreground/80">
              {state.transcript}
            </span>
          ) : null}
        </div>

        {phase === "error" ? (
          <button
            type="button"
            onClick={onRetry}
            className="ml-1 flex shrink-0 items-center gap-1 rounded-full px-2 py-1 text-[12px] text-muted-foreground transition-colors hover:bg-foreground/5 hover:text-foreground"
          >
            <RotateCcw className="size-3" />
            {t("voice.retry")}
          </button>
        ) : null}
        <button
          type="button"
          onClick={onEnd}
          aria-label={t("voice.end")}
          title={t("voice.end")}
          className="ml-1 flex size-6 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-foreground/5 hover:text-foreground"
        >
          <X className="size-3.5" />
        </button>
      </div>
    </div>
  );
});
