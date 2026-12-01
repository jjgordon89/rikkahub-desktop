// subprocess-engine/index.ts — Public entry for the reusable subprocess engine skeleton (T4).
// Modules:
//   process.ts   Subprocess lifecycle (spawn, tree kill, exit classification, stderr excerpt)
//   protocol.ts  stdout byte stream -> line frames -> JSON-RPC messages
//   bridge.ts    Protocol messages -> GenerationEvent translation base
//   errors.ts    Subprocess exit classification and diagnostic messages

export { spawnSubprocess, runSubprocessToExit } from "./process";
export type { SpawnSubprocessOptions, SubprocessHandle } from "./process";

export { createLineFramer, parseJsonRpcLine, MAX_LINE_BYTES } from "./protocol";
export type { FrameYield, JsonRpcMessage, JsonRpcErrorObject, ParseOutcome } from "./protocol";

export { startSubprocessBridge } from "./bridge";
export type {
  SubprocessEventMapper,
  StartBridgeOptions,
  SubprocessBridgeSession,
} from "./bridge";

export { classifySpawnError, classifyExit, describeExit } from "./errors";
export type { SubprocessExitKind, SubprocessExitInfo } from "./errors";
