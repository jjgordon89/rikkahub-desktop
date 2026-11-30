import i18n from "i18next";

/** Error code -> i18n key prefix shared by backend CodedError and frontend-synthesized error codes.
 *  Prefers localized message when a key exists, otherwise falls back to error.message. */
const ERROR_CODE_KEY_PREFIX = "errors.";

/** Extract a user-facing error message: prefers i18n translation for errorCode, then error.message, then fallback. */
export function extractErrorMessage(error: unknown, fallback: string): string {
  if (error && typeof error === "object" && "errorCode" in error) {
    const errorCode = (error as { errorCode?: unknown }).errorCode;
    if (typeof errorCode === "string" && errorCode) {
      const key = `${ERROR_CODE_KEY_PREFIX}${errorCode}`;
      if (i18n.exists(key)) return i18n.t(key);
    }
  }
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return fallback;
}
