// assets.d.ts — Module declaration for embedded .tar.gz assets (`with { type: "file" }`).

declare module "*.tar.gz" {
  /** Path handle for Bun `--compile` embedded asset; read bytes via Bun.file(path). */
  const path: string;
  export default path;
}
