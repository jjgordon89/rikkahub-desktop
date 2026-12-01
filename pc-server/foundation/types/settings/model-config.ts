export interface ModelConfig {
  favoriteModels: string[];
  chatModelId: string;
  // Fast model (aligned with APP 2.4.16): shared by lightweight background tasks like title generation and suggestions.
  fastModelId: string;
  // Per-feature toggles for fast model (default true). enableSuggestion aligns with Android Settings; titleGenerationEnabled is PC-first.
  enableSuggestion: boolean;
  titleGenerationEnabled: boolean;
  translateModeId: string;
  imageGenerationModelId: string;
  ocrModelId: string;
  compressModelId: string;
  // Model ID for the 'Optimize Prompt' button (empty string = unconfigured).
  promptOptimizeModelId: string;
  assistantId: string;
}
