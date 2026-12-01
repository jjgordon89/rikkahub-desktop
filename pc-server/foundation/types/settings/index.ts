import type { AppConfig } from "./app-config";
import type { MemoryConfig } from "./memory-config";
import type { ModelConfig } from "./model-config";
import type { ModelLayerConfig } from "./model-layer";
import type { PromptConfig } from "./prompt-config";
import type { NetworkConfig } from "./proxy-config";
import type { SearchConfig } from "./search-config";
import type { StorageConfig } from "./storage-config";
import type { ToolConfig } from "./tool-config";
import type { VoiceConfig } from "./voice-config";

/** Aggregated Settings interface. Guarantees the state.json serialization format; do not delete or rename fields when adding or splitting slices. */
export interface Settings
  extends AppConfig,
    ModelConfig,
    PromptConfig,
    SearchConfig,
    VoiceConfig,
    ModelLayerConfig,
    ToolConfig,
    StorageConfig,
    NetworkConfig,
    MemoryConfig {}

export type * from "./app-config";
export type * from "./memory-config";
export type * from "./model-config";
export type * from "./model-layer";
export type * from "./prompt-config";
export type * from "./proxy-config";
export type * from "./search-config";
export type * from "./storage-config";
export type * from "./tool-config";
export type * from "./voice-config";
