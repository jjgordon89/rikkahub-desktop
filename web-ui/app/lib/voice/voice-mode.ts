// lib/voice/voice-mode.ts — Hands-free voice mode loop orchestrator (speak -> ASR -> LLM -> TTS -> reopen mic)
//
// Modeled after Android 2.5.0 VoiceSessionController.runSession:
//   - ASR: reuses /api/asr/realtime (server-VAD) with {type:"turn_end"} turn boundary signal
//   - Reply: POST /api/conversations/:id/voice/send (shares the message send queue)
//   - TTS: reuses ttsController (chunked synthesis + playback); mutes mic during playback, 300ms tail gap before reopening
//   - Half-duplex (aligned with Android): no playback while speaking, no listening while playing; no barge-in.
//
// Module-level singleton (same pattern as ttsController): outlives component tree across route changes.

import api, { appendWebAuthQuery } from "~/services/api";
import { ttsController } from "~/lib/tts/tts-controller";
import { prepareSpeechText } from "~/lib/tts/text-filter";
import { useAppStore } from "~/stores/app-store";
import { startMicCapture, type MicCaptureHandle } from "./mic-capture";

export type VoicePhase = "off" | "connecting" | "listening" | "transcribing" | "speaking" | "error";

export interface VoiceModeState {
  phase: VoicePhase;
  /** Live transcript for the current utterance (shown while listening/transcribing). */
  transcript: string;
  error: string | null;
}

const initialVoiceState: VoiceModeState = { phase: "off", transcript: "", error: null };

/** Max wait for model reply (fallback for slow models to avoid hanging before speaking). */
const REPLY_TIMEOUT_MS = 180_000;
/** Speaker echo-decay gap between TTS end and reopening mic (matches Android 300ms). */
const MIC_REOPEN_DELAY_MS = 300;

interface VoiceSession {
  conversationId: string;
  providerId: string;
  sampleRate: number;
  socket: WebSocket | null;
  mic: MicCaptureHandle | null;
}

class VoiceModeController {
  private state: VoiceModeState = { ...initialVoiceState };
  private subscribers = new Set<(s: VoiceModeState) => void>();
  private session: VoiceSession | null = null;
  private running = false;
  private stopped = false;

  getState(): VoiceModeState {
    return this.state;
  }

  subscribe(listener: (s: VoiceModeState) => void): () => void {
    this.subscribers.add(listener);
    listener(this.state);
    return () => {
      this.subscribers.delete(listener);
    };
  }

  isActive(): boolean {
    const p = this.state.phase;
    return p !== "off" && p !== "error";
  }

  /** Enter voice mode for a conversation. Repeated calls restart (stopping the previous session first). */
  start(conversationId: string, providerId: string, sampleRate: number): void {
    this.stopInternal();
    this.stopped = false;
    this.running = true;
    this.setState({ phase: "connecting", transcript: "", error: null });
    void this.run(conversationId, providerId, sampleRate);
  }

  /** Stop voice mode (close mic, disconnect ASR, stop TTS, reset state). Idempotent. */
  stop(): void {
    this.stopInternal();
    this.setState({ ...initialVoiceState });
  }

  private stopInternal(): void {
    this.stopped = true;
    this.running = false;
    // Clear pending transcript throttle timer so no late setState fires after stop.
    if (this.transcriptThrottleTimer) {
      clearTimeout(this.transcriptThrottleTimer);
      this.transcriptThrottleTimer = null;
    }
    const s = this.session;
    this.session = null;
    if (s) {
      try {
        s.socket?.send(JSON.stringify({ type: "stop" }));
        s.socket?.close(1000, "voice-stop");
      } catch {
        /* Already disconnected, ignore */
      }
      s.mic?.stop();
    }
    ttsController.stop();
  }

  private setState(patch: Partial<VoiceModeState>): void {
    this.state = { ...this.state, ...patch };
    for (const sub of Array.from(this.subscribers)) {
      try {
        sub(this.state);
      } catch {
        /* Subscriber errors must not break the loop */
      }
    }
  }

  /** Throttle transcript preview updates to 100ms (trailing edge guarantees final text) to avoid
   *  high-frequency banner re-renders; phase/turn_end state updates remain immediate. */
  private transcriptThrottleTimer: ReturnType<typeof setTimeout> | null = null;
  private lastTranscriptPaintAt = 0;

  private setTranscript(transcript: string): void {
    const now = Date.now();
    const elapsed = now - this.lastTranscriptPaintAt;
    if (this.transcriptThrottleTimer) {
      clearTimeout(this.transcriptThrottleTimer);
      this.transcriptThrottleTimer = null;
    }
    if (elapsed >= 100) {
      this.lastTranscriptPaintAt = now;
      this.setState({ transcript });
    } else {
      this.transcriptThrottleTimer = setTimeout(() => {
        this.transcriptThrottleTimer = null;
        this.lastTranscriptPaintAt = Date.now();
        this.setState({ transcript });
      }, 100 - elapsed);
    }
  }

  /** Main loop: listen -> send -> speak -> reopen mic until stopped. Errors transition to error state. */
  private async run(conversationId: string, providerId: string, sampleRate: number): Promise<void> {
    try {
      while (this.running && !this.stopped) {
        const text = await this.listenOnce(conversationId, providerId, sampleRate);
        if (this.stopped || !this.running) return;
        if (!text) continue; // Empty utterance: listen again
        this.setState({ phase: "transcribing" });
        const reply = await this.sendAndAwaitReply(conversationId, text);
        if (this.stopped || !this.running) return;
        if (reply) await this.speak(reply);
        if (this.stopped || !this.running) return;
        // Echo-decay gap (only needed after playback), then next listenOnce reopens mic.
        if (reply) await delay(MIC_REOPEN_DELAY_MS);
      }
    } catch (err) {
      if (this.stopped) return;
      const message = err instanceof Error ? err.message : String(err);
      this.setState({ phase: "error", error: message });
    }
  }

  /** Listen for one utterance: open mic + ASR WS, wait for server VAD turn_end. Resolves null if stopped/errored. */
  private listenOnce(conversationId: string, providerId: string, sampleRate: number): Promise<string | null> {
    return new Promise<string | null>((resolve) => {
      let settled = false;
      const finish = (text: string | null) => {
        if (settled) return;
        settled = true;
        this.teardownCapture();
        resolve(text);
      };

      const socket = new WebSocket(appendWebAuthQuery("/api/asr/realtime").replace(/^http/i, "ws"));
      socket.binaryType = "arraybuffer";
      const session: VoiceSession = {
        conversationId,
        providerId,
        sampleRate,
        socket,
        mic: null,
      };
      this.session = session;

      socket.onopen = async () => {
        socket.send(JSON.stringify({ type: "start", providerId }));
        try {
          const mic = await startMicCapture(sampleRate, (frame) => {
            if (socket.readyState === WebSocket.OPEN) socket.send(frame);
          });
          if (this.session === session) session.mic = mic;
          else mic.stop();
        } catch (err) {
          finish(null);
          if (!this.stopped) {
            const message = err instanceof Error ? err.message : "mic";
            this.setState({ phase: "error", error: message });
          }
        }
      };
      socket.onmessage = (event) => {
        if (typeof event.data !== "string") return;
        let payload: { type?: string; transcript?: string; error?: string; status?: string };
        try {
          payload = JSON.parse(event.data);
        } catch {
          return; // Ignore non-JSON frames
        }
        if (payload.type === "status" && payload.status === "listening") {
          this.setState({ phase: "listening", transcript: "" });
        } else if (payload.type === "transcript") {
          // Update phase immediately; throttle transcript text updates.
          this.setState({ phase: "listening" });
          this.setTranscript(payload.transcript ?? "");
        } else if (payload.type === "turn_end") {
          const text = (payload.transcript ?? "").trim();
          finish(text.length > 0 ? text : null);
        } else if (payload.type === "error") {
          const message = payload.error || "asr";
          finish(null);
          if (!this.stopped) this.setState({ phase: "error", error: message });
        }
      };
      socket.onerror = () => {
        finish(null);
        if (!this.stopped) this.setState({ phase: "error", error: "asr-connect" });
      };
      socket.onclose = () => {
        // Unexpected disconnect (not initiated by stop): fail current utterance if listening.
        if (!settled && !this.stopped) finish(null);
      };
    });
  }

  private teardownCapture(): void {
    const s = this.session;
    if (!s) return;
    this.session = null;
    try {
      s.socket?.send(JSON.stringify({ type: "stop" }));
      s.socket?.close(1000, "turn-done");
    } catch {
      /* Already disconnected */
    }
    s.mic?.stop();
  }

  /** Send utterance and wait for model reply via queue channel; returns null on timeout/failure/stop. */
  private async sendAndAwaitReply(conversationId: string, text: string): Promise<string | null> {
    try {
      const result = await api.post<{ reply?: string | null }>(
        `conversations/${conversationId}/voice/send`,
        { parts: [{ type: "text", text }] },
        { timeout: false },
      );
      return typeof result?.reply === "string" && result.reply.trim().length > 0 ? result.reply : null;
    } catch {
      return null; // Send failure is non-fatal; reopen mic and continue
    }
  }

  /** Speak reply and wait for completion (ttsController Ended/Idle). Mic is muted during playback. */
  private speak(text: string): Promise<void> {
    return new Promise<void>((resolve) => {
      this.setState({ phase: "speaking" });
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        unsub();
        resolve();
      };
      const timeout = setTimeout(done, REPLY_TIMEOUT_MS); // Fallback to prevent stuck state
      const unsub = ttsController.subscribe((s) => {
        if (s.status === "Ended" || s.status === "Idle" || s.status === "Error") {
          clearTimeout(timeout);
          done();
        }
      });
      // Apply speech filter to raw reply text, matching regular message TTS.
      const display = useAppStore.getState().settings?.displaySetting;
      const filtered = prepareSpeechText(text, {
        onlyReadQuoted: display?.ttsOnlyReadQuoted === true,
        readOutsideBrackets: display?.ttsOnlyReadOutsideBrackets === true,
      });
      if (!filtered) {
        done();
        return;
      }
      ttsController.speak(filtered, "voice-mode", true);
    });
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export const voiceMode = new VoiceModeController();

import * as React from "react";

export function useVoiceModeState(): VoiceModeState {
  const [state, setState] = React.useState<VoiceModeState>(() => voiceMode.getState());
  React.useEffect(() => voiceMode.subscribe(setState), []);
  return state;
}
