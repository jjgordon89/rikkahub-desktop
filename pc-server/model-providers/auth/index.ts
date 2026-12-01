// model-providers/auth/index.ts — Barrel exports and OAuth provider guard.

import type { Provider } from "../../foundation/types";

export { createPiCredentialStore } from "./credential-store";
export { OAUTH_FLOWS, oauthFlowFor } from "./flows";
export { activeLoginEvents, cancelLogin, currentLoginEvent, initProviderAuthBroadcast, loginInProgress, logoutProvider, resumePrompt, startLogin } from "./login";
export { resolveProviderAuthForProvider } from "./resolve";
export { applyShaping, shapingFor } from "./shaping";
export { bundledModelsFor } from "./catalog";

/** Whether this provider uses subscription OAuth login (authMode=oauth). */
export function isOAuthProvider(provider: Provider): boolean {
  return provider.authMode === "oauth";
}
