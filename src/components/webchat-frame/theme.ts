// v1.2-w6: the widget's look as CSS variables on the chat frame's root. The Tailwind utilities read these
// variables directly (@theme inline in globals.css), so nothing else has to know the brand colour. The
// values come from fixed tables or a colour parsed as #rrggbb, never from free text.
import type { CSSProperties } from 'react';
import type { PublicAppearance } from '@/lib/webchat/appearance';

// 'round' is the app's own rounded-2xl, as the bubbles had before a shape could be chosen.
const BUBBLE = { round: 'calc(var(--radius) * 1.8)', soft: '0.625rem', square: '0.25rem' } as const;

export function frameStyle(look: Pick<PublicAppearance, 'color' | 'onColor' | 'bubble'>): CSSProperties {
  const style: Record<string, string> = { '--wc-bubble': BUBBLE[look.bubble] };
  if (look.color && look.onColor) {
    style['--primary'] = look.color;
    style['--primary-foreground'] = look.onColor;
    // Hover keeps the chosen colour: a mix could drop the text under 4.5:1.
    style['--primary-hover'] = look.color;
  }
  return style as CSSProperties;
}

/** The frame document's mode: light, or the visitor's system setting while the owner follows it. Returns the clean-up. */
export function followFrameMode(root: HTMLElement, win: Pick<Window, 'matchMedia'>, darkMode: PublicAppearance['darkMode']): () => void {
  const query = darkMode === 'auto' && typeof win.matchMedia === 'function' ? win.matchMedia('(prefers-color-scheme: dark)') : null;
  const apply = () => { root.dataset.mode = query?.matches ? 'dark' : 'light'; };
  apply();
  query?.addEventListener('change', apply);
  return () => query?.removeEventListener('change', apply);
}
