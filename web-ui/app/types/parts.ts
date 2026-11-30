// FE-P1-2: single-source wire contract — type-only re-export from
// pc-server/foundation/types/parts.ts.
// UIMessagePart is a legacy frontend alias (aligning with Android) for server MessagePart.
export type {
  ToolApprovalState,
  TextPart,
  ImagePart,
  VideoPart,
  AudioPart,
  DocumentPart,
  ReasoningPart,
  ToolPart,
  LoadingPart,
  ToolErrorOutput,
  ToolPendingOutput,
  ToolOutputEntry,
  MessagePart,
} from "@server/foundation/types/parts";
import type { MessagePart as ServerMessagePart } from "@server/foundation/types/parts";

export type UIMessagePart = ServerMessagePart;
