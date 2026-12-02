// search/custom-js-sandbox.ts — Run a custom search script outside the server heap.
// Fetch is proxied back here so the public-URL policy stays in the parent.

const SANDBOX_TIMEOUT_MS = 20_000;

export interface SandboxFetchResponse {
  status: number;
  ok: boolean;
  statusText: string;
  url: string;
  body: string;
}

export type SandboxFetch = (
  url: string,
  method: string,
  headers: Record<string, string>,
  body: string | null,
) => Promise<SandboxFetchResponse>;

export async function runSandboxedScript(
  script: string,
  invocation: string,
  args: unknown[],
  fetchImpl: SandboxFetch,
): Promise<unknown> {
  const worker = new Worker(new URL("./custom-js-worker.ts", import.meta.url));
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise((resolve, reject) => {
      timer = setTimeout(() => {
        worker.terminate();
        reject(new Error("Custom JS script timed out"));
      }, SANDBOX_TIMEOUT_MS);
      worker.onerror = (event) => {
        reject(new Error(event.message || "Custom JS script failed"));
      };
      worker.onmessage = (event: MessageEvent<{ type?: string; id?: number; url?: string; method?: string; headers?: Record<string, string>; body?: string | null; value?: unknown; message?: string }>) => {
        const data = event.data;
        if (data?.type === "fetch" && typeof data.id === "number") {
          void fetchImpl(String(data.url ?? ""), String(data.method ?? "GET"), data.headers ?? {}, data.body ?? null)
            .then((response) => {
              worker.postMessage({ id: data.id, type: "fetch-result", response });
            })
            .catch((err: unknown) => {
              worker.postMessage({
                id: data.id,
                type: "fetch-result",
                error: err instanceof Error ? err.message : String(err),
              });
            });
          return;
        }
        if (data?.type === "result") {
          resolve(data.value);
          return;
        }
        if (data?.type === "error") {
          reject(new Error(data.message || "Custom JS script failed"));
        }
      };
      worker.postMessage({ script, invocation, args });
    });
  } finally {
    if (timer) clearTimeout(timer);
    worker.terminate();
  }
}
