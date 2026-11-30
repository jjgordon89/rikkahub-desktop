import * as React from "react";

import { CHAT_CONTAINER, useContainerTabsStore, type ContainerKey } from "~/stores/container-tabs-store";

// Context for the container owning a pane column (multi-container split layout).
// Input controls (workspace files/permissions) read this instead of global activeTab so
// unfocused columns don't show a neighbor's state. Falls back to global active container when absent.
const PaneContainerContext = React.createContext<ContainerKey | null>(null);

export function PaneContainerProvider({
  container,
  children,
}: {
  container: ContainerKey;
  children: React.ReactNode;
}) {
  return <PaneContainerContext.Provider value={container}>{children}</PaneContainerContext.Provider>;
}

/** Container key for the current column (falls back to global active container). */
export function usePaneContainer(): ContainerKey {
  const fromContext = React.useContext(PaneContainerContext);
  const activeTab = useContainerTabsStore((state) => state.activeTab);
  return fromContext ?? activeTab ?? CHAT_CONTAINER;
}
