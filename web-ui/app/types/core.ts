/**
 * Message role enum (lowercase internally on frontend; wire DTO uses backend uppercase enum)
 * @see ai/src/main/java/me/rerere/ai/core/MessageRole.kt
 */
export type MessageRole = "system" | "user" | "assistant" | "tool";

// TokenUsage is a wire contract single-sourced from backend foundation/types/dto.ts (type-only re-export).
export type { TokenUsage } from "@server/foundation/types/dto";
