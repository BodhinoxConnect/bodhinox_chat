/** One card as a PNG picture. It is drawn in this browser; nothing is sent anywhere. */

import { saveBlob } from '@/components/analytics/insights/csv';
import { stemOf } from './board-file';
import { TOOLS } from './present';

/** Marks the part of a card that scrolls. A picture cannot, so it shows all of it. */
export const SCROLLS = 'data-scrolls';
/** Marks a table that is wider than its card. */
const WIDE = 'data-wide-table';

const px = (value: string) => Number.parseFloat(value) || 0;

/** Saves the card as it looks, without its buttons and with a line that says what it covers. False when the browser cannot draw it. */
export async function savePicture(card: HTMLElement, caption: string, name: string): Promise<boolean> {
  try {
    const { domToBlob } = await import('modern-screenshot');
    const look = getComputedStyle(card);
    const line = document.createElement('p');
    line.textContent = caption;
    line.className = 'text-xs text-muted-foreground';
    line.style.cssText = `position:absolute;visibility:hidden;width:${card.clientWidth - px(look.paddingLeft) - px(look.paddingRight)}px`;
    // In the card for a moment, to learn how it looks and how high it is. The copy is drawn without the app's styles.
    card.append(line);
    const { color, fontFamily, fontSize, fontWeight, lineHeight } = getComputedStyle(line);
    const high = line.offsetHeight;
    line.remove();
    line.style.cssText = '';
    // The copy of the card has a fill of its own, which would win over the colour.
    Object.assign(line.style, { color, webkitTextFillColor: color, fontFamily, fontSize, fontWeight, lineHeight, margin: '0', flex: 'none', overflowWrap: 'anywhere' });
    const box = card.querySelector(`[${SCROLLS}]`);
    const more = box ? Math.max(0, box.scrollHeight - box.clientHeight) : 0;
    const wide = card.querySelector(`[${WIDE}]`);
    const wider = wide ? Math.max(0, wide.scrollWidth - wide.clientWidth) : 0;
    const size = card.getBoundingClientRect();
    const blob = await domToBlob(card, {
      scale: 2,
      width: Math.ceil(size.width + wider),
      height: Math.ceil(size.height + more + (caption ? high + px(look.rowGap) : 0)),
      filter: (node) => !(node instanceof Element && node.matches(TOOLS.join(', '))),
      onCloneEachNode: (copy) => {
        if (!(copy instanceof HTMLElement) || !(copy.hasAttribute(SCROLLS) || copy.hasAttribute(WIDE))) return;
        // Open, or the picture would have scroll bars.
        copy.style.overflow = 'visible';
        if (more && copy.hasAttribute(SCROLLS)) Object.assign(copy.style, { height: 'auto', blockSize: 'auto', flex: 'none' });
      },
      onCloneNode: (copy) => {
        if (caption) copy.appendChild(line);
        if (!wider || !(copy instanceof HTMLElement)) return;
        // Everything around a wide table grows with it.
        for (let part = copy.querySelector<HTMLElement>(`[${WIDE}]`); part && part !== copy; part = part.parentElement) {
          Object.assign(part.style, { width: 'auto', inlineSize: 'auto', maxWidth: 'none', overflow: 'visible' });
        }
      },
      timeout: 8_000,
    });
    if (!blob?.size) return false;
    saveBlob(blob, `${stemOf(name) || 'chart'}.png`);
    return true;
  } catch {
    return false;
  }
}
