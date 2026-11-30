// Shared in-memory target-assistant selection for Extensions pages (Skills / Prompt Injection / Quick Phrases).
// null = follow active conversation assistant (settings.assistantId); resets to null whenever settings opens.
import { create } from "zustand";

interface ExtensionBindingState {
  assistantId: string | null;
}

export const useExtensionBindingStore = create<ExtensionBindingState>(() => ({ assistantId: null }));

export function setBindingAssistant(assistantId: string): void {
  useExtensionBindingStore.setState({ assistantId });
}

export function resetBindingAssistant(): void {
  useExtensionBindingStore.setState({ assistantId: null });
}
