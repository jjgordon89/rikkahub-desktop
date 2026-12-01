// Type shims for vendored pi dependencies (typecheck only; Bun resolves real JS at runtime).
// highlight.js@10 lacks a .d.ts for lib/index.js, which pi's syntax-highlight.ts imports.
declare module "highlight.js/lib/index.js";
