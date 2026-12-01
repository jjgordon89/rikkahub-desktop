// app-config/backup-config.ts — Pure WebDAV/S3 backup config normalization (moved here to break circular deps).

import type { S3Config, WebDavConfig } from "../foundation/types";
import { getStringArray, isRecord } from "../foundation/utils";

export function normalizeWebDavConfig(value: unknown): WebDavConfig {
  const raw = isRecord(value) ? value : {};
  const items = getStringArray(raw.items).filter((item) => item === "DATABASE" || item === "FILES");
  return {
    url: String(raw.url ?? ""),
    username: String(raw.username ?? ""),
    password: String(raw.password ?? ""),
    path: String(raw.path ?? "rikkahub_backups") || "rikkahub_backups",
    items: items.length ? items : ["DATABASE", "FILES"],
  };
}

export function normalizeS3Config(value: unknown): S3Config {
  const raw = isRecord(value) ? value : {};
  const items = getStringArray(raw.items).filter((item) => item === "DATABASE" || item === "FILES");
  // Align with Android fields: migrate forcePathStyle -> pathStyle (default true); ignore deprecated prefix.
  const hasPath = "pathStyle" in raw;
  const hasForce = "forcePathStyle" in raw;
  const pathStyle = hasPath ? raw.pathStyle === true : hasForce ? raw.forcePathStyle === true : true;
  return {
    endpoint: String(raw.endpoint ?? ""),
    accessKeyId: String(raw.accessKeyId ?? ""),
    secretAccessKey: String(raw.secretAccessKey ?? ""),
    bucket: String(raw.bucket ?? ""),
    region: String(raw.region ?? "auto") || "auto",
    pathStyle,
    items: items.length ? items : ["DATABASE", "FILES"],
  };
}
