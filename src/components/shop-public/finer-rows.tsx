/** Cards in rows with the rarer settings: the room between them, a slider on phones alone, and the place of a slider's arrows. Without one it is CardRows alone. */
import type { ComponentProps, CSSProperties } from 'react';
import { join } from './design';
import finer from './finer.module.css';
import { str } from './section-kit';
import { CardRows } from './section-options';

const ACROSS: Record<string, string> = { none: '0px', small: '0.5rem', large: '2.5rem' };
const DOWN: Record<string, string> = { none: '0px', small: '0.5rem', large: '3.5rem' };

/** `titled`: a title stands over the cards, and arrows above go beside it. */
export function FinerRows({ titled = true, ...rows }: ComponentProps<typeof CardRows> & { titled?: boolean }) {
  const { values } = rows, view = str(values, 'view'), across = ACROSS[str(values, 'cardGap') ?? ''], down = DOWN[str(values, 'rowGap') ?? ''];
  const className = join(across && finer.across, down && finer.down, view === 'phoneSlider' && finer.phoneSlider, view === 'phoneSlider' && rows.words && finer.words,
    view === 'slider' && str(values, 'arrowsAt') === 'above' && `${finer.arrowsAbove} ${titled ? finer.titled : finer.untitled}`);
  const cards = <CardRows {...rows} />;
  return className ? <div className={className} style={{ ...(across && { '--card-across': across }), ...(down && { '--card-down': down }) } as CSSProperties}>{cards}</div> : cards;
}
