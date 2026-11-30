import { toCanvas, toPng } from "html-to-image";

// Hard per-side canvas pixel limit; reject early to avoid corrupted output or errors.
const MAX_DIMENSION = 32767;

export interface CaptureNodeOptions {
  pixelRatio?: number;
  backgroundColor?: string;
  filter?: (node: Node) => boolean;
}

/**
 * Wait for registered @font-face fonts to load (with timeout fallback) so code blocks
 * and math formulas render with the intended fonts.
 */
async function waitForFonts(timeoutMs = 1500): Promise<void> {
  if (typeof document === "undefined" || !("fonts" in document)) return;
  await Promise.race([
    document.fonts.ready,
    new Promise((resolve) => setTimeout(resolve, timeoutMs)),
  ]);
}

/**
 * Wait for all <img> elements in the container to finish loading (with per-image timeout)
 * so async images don't render blank in html-to-image.
 */
async function waitForImages(node: HTMLElement, timeoutMs = 3000): Promise<void> {
  const imgs = Array.from(node.querySelectorAll("img"));
  if (imgs.length === 0) return;
  await Promise.all(
    imgs.map((img) => {
      if (img.complete && img.naturalWidth > 0) return Promise.resolve();
      return Promise.race([
        new Promise<void>((resolve) => {
          img.addEventListener("load", () => resolve(), { once: true });
          img.addEventListener("error", () => resolve(), { once: true });
        }),
        new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
      ]);
    }),
  );
}

/**
 * Default filter: skip `data-export-ignore="true"` nodes and `display:none` nodes.
 */
function defaultFilter(node: Node): boolean {
  if (node instanceof HTMLElement) {
    if (node.dataset.exportIgnore === "true") return false;
    if (window.getComputedStyle(node).display === "none") return false;
  }
  return true;
}

/**
 * Capture a DOM node as a PNG data URL.
 *
 * Stability measures:
 * 1. Wait for fonts (document.fonts.ready with timeout)
 * 2. Guard against the 32767px canvas dimension limit
 * 3. Warmup pass with toCanvas so html-to-image preloads and decodes images
 * 4. cacheBust + filter for ignored/hidden elements
 */
export async function captureNodeAsPng(
  node: HTMLElement,
  options: CaptureNodeOptions = {},
): Promise<string> {
  const { pixelRatio = 2, backgroundColor, filter = defaultFilter } = options;

  await waitForFonts();
  await waitForImages(node);

  const width = node.scrollWidth;
  const height = node.scrollHeight;
  if (width > MAX_DIMENSION || height > MAX_DIMENSION) {
    throw new Error(
      `Content is too large to export as an image (${width}×${height}); max dimension is ${MAX_DIMENSION}px. Please select fewer messages.`,
    );
  }

  const captureOptions = {
    pixelRatio,
    cacheBust: true,
    backgroundColor,
    filter,
    width,
    height,
  };

  // Warmup pass so html-to-image preloads and decodes image resources; discard result.
  const warmup = await toCanvas(node, captureOptions);
  warmup.width = 0;
  warmup.height = 0;

  return toPng(node, captureOptions);
}
