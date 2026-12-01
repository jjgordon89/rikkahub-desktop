// workspace/tools/types.ts — Ported tool contract (minimal shared shape of the pi tool execution core on PC).
// pi's AgentTool carries TUI rendering and TypeBox schema; PC only takes the execute core,
// uses OpenAI JSON Schema shape (matching tools/definitions.ts), and delegates rendering to web-ui (M2).

export interface ToolTextContent {
  type: "text";
  text: string;
}

export interface ToolImageContent {
  type: "image";
  /** base64 (without data: prefix, matching pi ImageContent) */
  data: string;
  mimeType: string;
}

export type WorkspaceToolContent = ToolTextContent | ToolImageContent;

export interface WorkspaceToolOutput<TDetails = unknown> {
  content: WorkspaceToolContent[];
  details?: TDetails;
}

/** Partial output callback during bash execution (pi onUpdate semantics: full snapshot each time, not delta). */
export type WorkspaceToolUpdate = (partial: WorkspaceToolOutput<unknown>) => void;

export interface WorkspaceToolDefinition<TArgs, TDetails = unknown> {
  name: string;
  /** Verbatim pi tool description (sent in model tools declaration) */
  description: string;
  /** JSON Schema in OpenAI function.parameters shape */
  parameters: Record<string, unknown>;
  execute(args: TArgs, signal?: AbortSignal, onUpdate?: WorkspaceToolUpdate): Promise<WorkspaceToolOutput<TDetails>>;
}
