// foundation/password-hash.ts — Slow password hashes for the web access password.
// New hashes are scrypt. Existing HMAC-SHA256 hashes still verify and are upgraded on login.

import { createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_LENGTH = 32;

export function legacyWebPasswordHash(password: string): string {
  return createHmac("sha256", "rikkahub-web-auth-v1").update(password).digest("hex");
}

function scryptKey(password: string, salt: Buffer, n: number, r: number, p: number): Buffer {
  return scryptSync(password, salt, KEY_LENGTH, { N: n, r, p, maxmem: 64 * 1024 * 1024 });
}

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const key = scryptKey(password, salt, SCRYPT_N, SCRYPT_R, SCRYPT_P);
  return formatScrypt(SCRYPT_N, SCRYPT_R, SCRYPT_P, salt, key);
}

/** Stable hash for a deployer password so issued tokens survive a process restart. */
export function hashDeploymentPassword(password: string): string {
  const salt = createHash("sha256").update("rikkahub-web-auth-cli-v1").digest();
  const key = scryptKey(password, salt, SCRYPT_N, SCRYPT_R, SCRYPT_P);
  return formatScrypt(SCRYPT_N, SCRYPT_R, SCRYPT_P, salt, key);
}

function formatScrypt(n: number, r: number, p: number, salt: Buffer, key: Buffer): string {
  return `scrypt$${n}$${r}$${p}$${salt.toString("base64")}$${key.toString("base64")}`;
}

export function isSlowPasswordHash(hash: string): boolean {
  return hash.startsWith("scrypt$");
}

function verifyScrypt(password: string, stored: string): boolean {
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const n = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (!Number.isInteger(n) || !Number.isInteger(r) || !Number.isInteger(p) || n < 2 || r < 1 || p < 1) return false;
  const salt = Buffer.from(parts[4] ?? "", "base64");
  const expected = Buffer.from(parts[5] ?? "", "base64");
  if (salt.length === 0 || expected.length === 0) return false;
  const actual = scryptSync(password, salt, expected.length, { N: n, r, p, maxmem: 64 * 1024 * 1024 });
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}

export function verifyPassword(password: string, stored: string): boolean {
  if (isSlowPasswordHash(stored)) return verifyScrypt(password, stored);
  const legacy = legacyWebPasswordHash(password);
  if (legacy.length !== stored.length) return false;
  return timingSafeEqual(Buffer.from(legacy, "utf8"), Buffer.from(stored, "utf8"));
}
