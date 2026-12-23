// v3.0-e: "Download picture" on a chart card. The card is drawn to a PNG in this browser (modern-screenshot, loaded on
// the first use) and saved; nothing is sent to the server. Marked parts ([data-no-picture]: the button, a hovering
// tooltip) are left out.

import { saveBlob, slug } from './csv';

const CLEAR = new Set(['', 'transparent', 'rgba(0, 0, 0, 0)']);

/** False for a part that must not be in the picture. */
export function inPicture(node: Node): boolean {
  return !(node.nodeType === 1 && (node as Element).hasAttribute('data-no-picture'));
}

/** Draws `card` as it looks now and saves it as `<title>.png`. Throws when the browser cannot draw it. */
export async function downloadCardPicture(card: HTMLElement, title: string): Promise<string> {
  const { domToCanvas } = await import('modern-screenshot');
  const backgroundColor = [card, document.body, document.documentElement]
    .map((el) => getComputedStyle(el).backgroundColor).find((c) => !CLEAR.has(c)) ?? '#ffffff';
  const canvas = await domToCanvas(card, { scale: 2, backgroundColor, filter: inPicture, timeout: 8_000 });
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!blob) throw new Error('The picture could not be made');
  const file = `${slug(title)}.png`;
  saveBlob(blob, file);
  return file;
}
