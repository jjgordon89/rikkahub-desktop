// lib/voice/mic-capture.ts — Microphone capture + PCM16 encoding (shared by dictation and voice mode)
//
// Pipeline: getUserMedia -> AudioContext -> ScriptProcessor -> resample -> PCM16 -> fixed-size frames -> onFrame.
// Network-agnostic (caller sends frames over its own WebSocket).
//
// Extracted from chat-input's inline ASR capture logic so both paths share one implementation.

const FRAME_SIZE = 4096;

function resampleLinear(input: Float32Array, inputRate: number, outputRate: number): Float32Array {
  if (inputRate === outputRate) return input;
  const ratio = inputRate / outputRate;
  const outputLength = Math.max(1, Math.round(input.length / ratio));
  const output = new Float32Array(outputLength);
  for (let i = 0; i < outputLength; i++) {
    const sourceIndex = i * ratio;
    const left = Math.floor(sourceIndex);
    const right = Math.min(input.length - 1, left + 1);
    const weight = sourceIndex - left;
    output[i] = input[left] * (1 - weight) + input[right] * weight;
  }
  return output;
}

function floatToPcm16(input: Float32Array): ArrayBuffer {
  const buffer = new ArrayBuffer(input.length * 2);
  const view = new DataView(buffer);
  for (let i = 0; i < input.length; i++) {
    const sample = Math.max(-1, Math.min(1, input[i]));
    view.setInt16(i * 2, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
  }
  return buffer;
}

export interface MicCaptureHandle {
  /** Stop capture and release all resources (close AudioContext, stop mic tracks). Idempotent. */
  stop: () => void;
}

/**
 * Start microphone capture. targetSampleRate depends on provider (24k for openai_realtime, 16k otherwise).
 * Invokes onFrame with each PCM16 ArrayBuffer; returns cleanup handle. Throws if mic is unavailable.
 */
export async function startMicCapture(
  targetSampleRate: number,
  onFrame: (frame: ArrayBuffer) => void,
): Promise<MicCaptureHandle> {
  // Capability check: getUserMedia requires a secure context (HTTPS/localhost). On plain HTTP IP
  // (e.g. Docker), navigator.mediaDevices is undefined; throw a coded error so callers show a friendly message.
  if (typeof navigator === "undefined" || typeof navigator.mediaDevices?.getUserMedia !== "function") {
    throw new Error("mic_insecure_context");
  }
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
  });
  const AudioContextCtor =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  const audioContext = new AudioContextCtor();
  const source = audioContext.createMediaStreamSource(stream);
  const processor = audioContext.createScriptProcessor(FRAME_SIZE, 1, 1);

  let pending: Int16Array[] = [];
  let pendingSamples = 0;
  let stopped = false;

  const rate = Math.max(8000, targetSampleRate);
  processor.onaudioprocess = (event) => {
    if (stopped) return;
    const channel = event.inputBuffer.getChannelData(0);
    const pcmBuffer = floatToPcm16(resampleLinear(channel, audioContext.sampleRate, rate));
    const chunk = new Int16Array(pcmBuffer);
    pending.push(chunk);
    pendingSamples += chunk.length;
    while (pendingSamples >= FRAME_SIZE) {
      const frame = new Int16Array(FRAME_SIZE);
      let offset = 0;
      while (offset < FRAME_SIZE) {
        const head = pending[0];
        const take = Math.min(head.length, FRAME_SIZE - offset);
        frame.set(head.subarray(0, take), offset);
        offset += take;
        if (take === head.length) {
          pending.shift();
        } else {
          pending[0] = head.subarray(take);
        }
        pendingSamples -= take;
      }
      onFrame(frame.buffer);
    }
  };
  source.connect(processor);
  processor.connect(audioContext.destination);

  return {
    stop: () => {
      if (stopped) return;
      stopped = true;
      processor.onaudioprocess = null;
      processor.disconnect();
      source.disconnect();
      void audioContext.close().catch(() => undefined);
      stream.getTracks().forEach((track) => track.stop());
      pending = [];
      pendingSamples = 0;
    },
  };
}
