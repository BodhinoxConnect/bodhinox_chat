// Khaga Support element screenshots (plan §4): the element a page note is pinned to plus 48 px
// around it, with every customer-content region masked before anything is drawn.
//
// Masked: anything marked data-support-redact, password fields, [data-private] and iframes. Two
// layers: nothing inside a masked element is copied into the picture at all (the renderer's filter),
// and every masked box is painted solid grey over the result. The member sees the exact image before
// it is attached and can remove it. modern-screenshot is loaded only when a note is pinned.

import { SUPPORT_FILE_LIMITS } from "@/lib/support/file-sniff";
import { REDACT_ATTR } from "./annotation-meta";

export const MASK_SELECTOR = `[${REDACT_ATTR}], input[type="password"], [data-private], iframe`;
export const MASK_FILL = "#8e8e93";
export const CROP_PADDING = 48;
/** Khaga Support's own layers (panel, picker, toolbar) are never in a screenshot. */
const OWN_ATTR = "data-khaga-support";

type Node_ = { nodeType: number; parentElement: El | null };
type El = Node_ & { tagName: string; getAttribute(name: string): string | null };

const ELEMENT = 1;
const isEl = (n: Node_): n is El => n.nodeType === ELEMENT;

/** An element whose box is greyed out and whose content is never drawn. */
export function isMasked(el: El): boolean {
  if (el.getAttribute(REDACT_ATTR) !== null || el.getAttribute("data-private") !== null) return true;
  const tag = el.tagName.toUpperCase();
  return tag === "IFRAME" || (tag === "INPUT" && (el.getAttribute("type") ?? "").toLowerCase() === "password");
}

/**
 * The renderer's filter: keeps a node unless it sits inside a masked element (the masked element
 * itself stays, empty, so the layout keeps its shape) or belongs to Khaga Support.
 */
export function keepNode(node: Node_): boolean {
  if (isEl(node) && node.getAttribute(OWN_ATTR) !== null) return false;
  for (let p = node.parentElement; p; p = p.parentElement) {
    if (isMasked(p) || p.getAttribute(OWN_ATTR) !== null) return false;
  }
  return true;
}

/** Greys a masked element in the copy the renderer draws, and drops any value it holds. */
export function greyClone(cloned: unknown): void {
  const el = cloned as (El & { style?: CSSStyleDeclaration; value?: string; removeAttribute?: (n: string) => void }) | null;
  if (!el || el.nodeType !== ELEMENT || !isMasked(el) || !el.style) return;
  el.style.background = MASK_FILL;
  el.style.backgroundImage = "none";
  el.style.color = "transparent";
  el.style.borderColor = MASK_FILL;
  if (typeof el.value === "string") el.value = "";
  el.removeAttribute?.("value");
  el.removeAttribute?.("src");
  el.removeAttribute?.("srcdoc");
  el.removeAttribute?.("placeholder");
}

export interface Box { x: number; y: number; width: number; height: number }

/** The element's box plus padding, kept inside the window. Null when nothing of it is on screen. */
export function cropBox(r: { left: number; top: number; width: number; height: number }, view: { width: number; height: number },
  pad = CROP_PADDING): Box | null {
  const x = Math.max(0, Math.floor(r.left - pad));
  const y = Math.max(0, Math.floor(r.top - pad));
  const right = Math.min(view.width, Math.ceil(r.left + r.width + pad));
  const bottom = Math.min(view.height, Math.ceil(r.top + r.height + pad));
  return right - x >= 1 && bottom - y >= 1 ? { x, y, width: right - x, height: bottom - y } : null;
}

/** The masked boxes that touch the crop, in the crop's own coordinates. */
export function maskBoxes(boxes: readonly { left: number; top: number; width: number; height: number }[], crop: Box): Box[] {
  return boxes.flatMap((b) => {
    const x = Math.max(b.left, crop.x);
    const y = Math.max(b.top, crop.y);
    const right = Math.min(b.left + b.width, crop.x + crop.width);
    const bottom = Math.min(b.top + b.height, crop.y + crop.height);
    return right > x && bottom > y ? [{ x: x - crop.x, y: y - crop.y, width: right - x, height: bottom - y }] : [];
  });
}

/** Scales a size down (never up) to fit the screenshot limit of 1600×1200. */
export function fitSize(width: number, height: number,
  max = { width: SUPPORT_FILE_LIMITS.screenshotWidth, height: SUPPORT_FILE_LIMITS.screenshotHeight }): { width: number; height: number } {
  const scale = Math.min(1, max.width / width, max.height / height);
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

export interface Screenshot { blob: Blob; width: number; height: number }

const toBlob = (canvas: HTMLCanvasElement, quality: number) =>
  new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/webp", quality));

/**
 * A masked screenshot of the element and 48 px around it, as WebP of at most 1 MB and 1600×1200.
 * Null when the element is off screen or the browser cannot draw it (the note is saved without one).
 */
export async function captureElement(target: Element): Promise<Screenshot | null> {
  const crop = cropBox(target.getBoundingClientRect(), { width: window.innerWidth, height: window.innerHeight });
  if (!crop) return null;
  try {
    const { domToCanvas } = await import("modern-screenshot");
    const root = document.body;
    const origin = root.getBoundingClientRect();
    const backgroundColor = [root, document.documentElement].map((e) => getComputedStyle(e).backgroundColor)
      .find((c) => c && c !== "transparent" && c !== "rgba(0, 0, 0, 0)") ?? "#ffffff";
    const page = await domToCanvas(root, {
      scale: 1,
      backgroundColor,
      filter: (node) => keepNode(node as unknown as Node_),
      onCloneEachNode: greyClone,
      timeout: 8_000,
      // Scrolled panes are drawn where the member sees them, so the crop matches the screen.
      features: { restoreScrollPosition: true },
    });
    // Cut the crop out of the page, then paint every masked box on top.
    const size = fitSize(crop.width, crop.height);
    let canvas = document.createElement("canvas");
    canvas.width = size.width;
    canvas.height = size.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    const sx = page.width / Math.max(1, origin.width);
    ctx.drawImage(page, (crop.x - origin.left) * sx, (crop.y - origin.top) * sx, crop.width * sx, crop.height * sx, 0, 0, size.width, size.height);
    const k = size.width / crop.width;
    ctx.fillStyle = MASK_FILL;
    const masked = Array.from(document.querySelectorAll(MASK_SELECTOR))
      .filter((el) => !el.closest(`[${OWN_ATTR}]`))
      .map((el) => el.getBoundingClientRect());
    for (const b of maskBoxes(masked, crop)) ctx.fillRect(b.x * k, b.y * k, b.width * k, b.height * k);

    // WebP at falling quality, then smaller, until it fits 1 MB.
    for (let attempt = 0; attempt < 6; attempt++) {
      const blob = await toBlob(canvas, Math.max(0.5, 0.86 - attempt * 0.12));
      if (blob && blob.size <= SUPPORT_FILE_LIMITS.screenshotBytes) return { blob, width: canvas.width, height: canvas.height };
      if (attempt >= 2) {
        const smaller = document.createElement("canvas");
        smaller.width = Math.max(1, Math.round(canvas.width * 0.75));
        smaller.height = Math.max(1, Math.round(canvas.height * 0.75));
        smaller.getContext("2d")?.drawImage(canvas, 0, 0, smaller.width, smaller.height);
        canvas = smaller;
      }
    }
    return null;
  } catch {
    return null;
  }
}
