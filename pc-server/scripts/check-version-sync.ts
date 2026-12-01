// scripts/check-version-sync.ts — CI check ensuring all 4 version declarations stay in sync (N-6).
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..", "..");

const updatesSource = readFileSync(join(root, "pc-server", "updates", "index.ts"), "utf8");
const appVersion = updatesSource.match(/export const APP_VERSION = "([^"]+)"/)?.[1];

const tauriVersion = (JSON.parse(readFileSync(join(root, "web-ui", "src-tauri", "tauri.conf.json"), "utf8")) as { version?: string }).version;

const cargoSource = readFileSync(join(root, "web-ui", "src-tauri", "Cargo.toml"), "utf8");
const cargoVersion = cargoSource.match(/^version = "([^"]+)"/m)?.[1];

const aboutSource = readFileSync(join(root, "web-ui", "app", "components", "settings", "about.tsx"), "utf8");
const aboutVersion = aboutSource.match(/const APP_VERSION = "([^"]+)"/)?.[1];

const versions: Record<string, string | undefined> = {
  "pc-server/updates/index.ts APP_VERSION": appVersion,
  "web-ui/src-tauri/tauri.conf.json": tauriVersion,
  "web-ui/src-tauri/Cargo.toml": cargoVersion,
  "web-ui/app/components/settings/about.tsx": aboutVersion,
};

const values = Object.values(versions);
if (values.some((v) => !v) || new Set(values).size !== 1) {
  console.error("Version mismatch:");
  for (const [where, v] of Object.entries(versions)) console.error(`  ${where}: ${v ?? "(not found)"}`);
  process.exit(1);
}
console.log(`Version sync check passed: ${appVersion}`);
