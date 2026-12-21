'use client';

import { useEffect } from 'react';

/** Bars that tuck away while the reader scrolls down a list: marked ones, and the section's tabs above a full-height list. */
const TUCKED = '.studio-main [data-tuck], .studio-main:has(> .studio-inbox, > .studio-fill) > .studio-section-tabs';
/** How far a finger must travel one way before the bars move, so a small wobble does nothing. */
const TRAVEL = 24;

const shell = () => document.querySelector<HTMLElement>('.studio-shell');
/** Brings the bars back. */
export const showBars = () => shell()?.removeAttribute('data-tucked');

/**
 * Phones and tablets: scrolling down hides the top bar, the tabs and the toolbar and shrinks the tab bar,
 * scrolling up brings them back (mobile.css does the movement). An open chat is left alone.
 */
export function useTuckBars(pathname: string) {
  useEffect(() => {
    showBars();
    const phone = window.matchMedia('(max-width: 1023px)');
    // Where each list was when it last turned round; a list not seen yet starts at its top.
    const turns = new WeakMap<HTMLElement, number>();
    let settled = 0;

    const onScroll = (event: Event) => {
      const el = event.target;
      if (!phone.matches || !(el instanceof HTMLElement) || !el.closest('.studio-main') || el.closest('[data-mobile-thread]')) return;
      // Only the page or its main list: not a text box, a menu or a row that scrolls sideways.
      if (el.clientHeight < window.innerHeight * 0.4) return;
      const top = Math.max(0, el.scrollTop);
      const root = shell();
      // Hiding a bar makes the list taller, which can itself move the list: wait until that is over.
      if (!root) return;
      if (event.timeStamp < settled) {
        turns.set(el, top);
        return;
      }
      const tucked = root.hasAttribute('data-tucked');
      const left = el.scrollHeight - el.clientHeight - top;
      // A full-height list gets taller when its bars leave; a page scrolls as one, under the bars.
      const isPage = el.classList.contains('studio-main');
      // Measure from the furthest point reached the way the bars already are.
      const last = turns.get(el) ?? 0;
      const from = tucked ? Math.max(last, top) : Math.min(last, top);
      turns.set(el, from);

      if (tucked) {
        if (from - top < TRAVEL && top > 8 && (isPage || left > 4)) return;
        root.removeAttribute('data-tucked');
      } else {
        if (top - from < TRAVEL || top < 64) return;
        const bars = isPage ? [] : [...document.querySelectorAll<HTMLElement>(TUCKED)];
        const heights = bars.map((bar) => bar.offsetHeight);
        // A list that would then fit has nothing to gain.
        if (!isPage && left < heights.reduce((sum, height) => sum + height, 220)) return;
        bars.forEach((bar, index) => bar.style.setProperty('--bar-height', `${heights[index]}px`));
        root.setAttribute('data-tucked', '');
      }
      turns.set(el, top);
      settled = event.timeStamp + 400;
    };

    // Moving into a hidden bar with a keyboard or a screen reader brings it back.
    const onFocus = (event: FocusEvent) => {
      if (event.target instanceof Element && event.target.closest(`.studio-header, .mobile-tab-bar, ${TUCKED}`)) showBars();
    };
    document.addEventListener('scroll', onScroll, { capture: true, passive: true });
    document.addEventListener('focusin', onFocus);
    return () => {
      document.removeEventListener('scroll', onScroll, { capture: true });
      document.removeEventListener('focusin', onFocus);
    };
  }, [pathname]);
}
