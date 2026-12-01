// foundation/errors.ts — Business error code channel.
//
// Background (beta feedback on /compact i18n): backend error messages were hardcoded Chinese passed straight through HTTP,
// shown directly in frontend toasts — English UI users saw Chinese errors. Backend has no request locale context (nor should it,
// copy belongs to the presentation layer), so error codes are the right pattern: backend throws CodedError (code + fallback message), HTTP responses carry
// an errorCode field, and frontend looks up i18n by code, falling back to backend message. Legacy endpoints / uncoded errors
// omit errorCode and keep existing frontend behavior — backward compatible, opt-in for future business errors.
export class CodedError extends Error {
  constructor(
    message: string,
    readonly errorCode: string,
  ) {
    super(message);
    this.name = "CodedError";
  }
}
