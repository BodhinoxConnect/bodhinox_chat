'use client';

/**
 * The selected pill of a segmented row, sliding between its choices like Apple's: it stretches towards the new choice
 * and springs into place. Put it as the first child of the row (the row needs `relative`); it follows the choice marked
 * aria-current, aria-checked, aria-selected or data-pill-on. Until it is measured each choice draws its own background
 * (globals: src/app/pill-and-ai.css). A pressed link moves the pill at once, before its page has loaded.
 */

import { useEffect, useRef } from 'react';

const CHOSEN = '[aria-current="page"], [aria-checked="true"], [aria-selected="true"], [data-pill-on="true"]';

export function SlidingPill({ as: Tag = 'span' }: { as?: 'span' | 'li' }) {
  const ref = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const pill = ref.current;
    const row = pill?.parentElement;
    if (!pill || !row) return;
    let chosen: HTMLElement | null = null;
    let pressed: HTMLElement | null = null;
    let timer = 0;

    const place = () => {
      const target = pressed ?? chosen;
      if (!target || !target.offsetWidth) { delete row.dataset.slid; return; }
      const a = target.getBoundingClientRect();
      const b = row.getBoundingClientRect();
      // Rects are scaled while a window animates in; offsetWidth is not.
      const scale = b.width / row.offsetWidth || 1;
      const left = (a.left - b.left) / scale - row.clientLeft + row.scrollLeft;
      const top = (a.top - b.top) / scale - row.clientTop + row.scrollTop;
      const right = row.clientWidth - left - target.offsetWidth;
      const first = row.dataset.slid === undefined;
      const before = parseFloat(pill.style.left);
      if (Math.abs(before - left) > 1) pill.dataset.to = left > before ? 'right' : 'left';
      if (first) pill.style.transition = 'none';
      pill.style.left = `${left}px`;
      pill.style.right = `${right}px`;
      pill.style.top = `${top}px`;
      pill.style.height = `${target.offsetHeight}px`;
      // The same corners as the choice it sits under, whatever the row.
      pill.style.borderRadius = getComputedStyle(target).borderRadius;
      row.dataset.slid = '';
      if (first) { void pill.offsetWidth; pill.style.transition = ''; }
    };
    const sizes = new ResizeObserver(place);
    const read = () => {
      const next = row.querySelector<HTMLElement>(CHOSEN);
      if (next !== chosen) {
        if (chosen) sizes.unobserve(chosen);
        if (next) sizes.observe(next);
        chosen = next;
        pressed = null;
      }
      place();
    };
    const press = (event: MouseEvent) => {
      const link = (event.target as Element).closest<HTMLElement>('a[href]');
      if (!link || !row.contains(link) || event.defaultPrevented && link === chosen || event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      pressed = link;
      place();
      // The page never opened: go back to where it is.
      window.clearTimeout(timer);
      timer = window.setTimeout(() => { pressed = null; place(); }, 15_000);
    };
    const marks = new MutationObserver(read);
    marks.observe(row, { subtree: true, childList: true, attributes: true, attributeFilter: ['aria-current', 'aria-checked', 'aria-selected', 'data-pill-on'] });
    sizes.observe(row);
    row.addEventListener('click', press);
    read();
    return () => {
      marks.disconnect();
      sizes.disconnect();
      row.removeEventListener('click', press);
      window.clearTimeout(timer);
      delete row.dataset.slid;
    };
  }, []);
  return <Tag ref={(node: HTMLElement | null) => { ref.current = node; }} aria-hidden role={Tag === 'li' ? 'presentation' : undefined} data-slot="segmented-pill" />;
}
