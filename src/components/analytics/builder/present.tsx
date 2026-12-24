'use client';

/** A dashboard over the whole screen, and a dashboard on paper. */

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Dialog as DialogPrimitive } from '@base-ui/react/dialog';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';

/* ---- Presenting ---- */

/**
 * A window as large as the app, so the page behind it is out of reach. Windows opened while presenting (a chart in large, the
 * chats of a point) have to be among the children: then Escape closes only the one in front.
 */
export function Present({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const t = useTranslations('Analytics.builder.board');
  const popup = useRef<HTMLDivElement>(null);
  useFullScreen(onClose);
  return (
    <DialogPrimitive.Root open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogPrimitive.Portal>
        {/* Focused itself, so the arrow keys scroll at once. */}
        <DialogPrimitive.Popup ref={popup} initialFocus={popup}
          className="slim-scroll fixed inset-0 z-50 overflow-y-auto overscroll-contain bg-background pb-[env(safe-area-inset-bottom)] text-foreground outline-none duration-(--motion-fast) data-open:animate-in data-open:fade-in-0">
          <div className="sticky top-0 z-20 bg-background pt-[env(safe-area-inset-top)]">
            <div className="flex min-h-14 items-center gap-3 px-4 py-2 sm:px-6 xl:px-9">
              <DialogPrimitive.Title title={title} className="min-w-0 flex-1 truncate text-[15px] font-semibold"><bdi>{title}</bdi></DialogPrimitive.Title>
              <DialogPrimitive.Close render={<Button type="button" variant="outline" />}>{t('done')}</DialogPrimitive.Close>
            </div>
          </div>
          <div className="space-y-4 px-4 pt-1 pb-6 sm:px-6 xl:px-9">{children}</div>
        </DialogPrimitive.Popup>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

/** Full screen where the browser allows it. Leaving it with the browser's own Escape ends the presentation too. */
function useFullScreen(onLeave: () => void) {
  const leave = useRef(onLeave);
  useEffect(() => { leave.current = onLeave; });
  useEffect(() => {
    const root = document.documentElement;
    let entered = false;
    let gone = false;
    const exit = () => { if (document.fullscreenElement === root) document.exitFullscreen().catch(() => {}); };
    const onChange = () => {
      if (document.fullscreenElement === root) entered = true;
      else if (entered) leave.current();
    };
    document.addEventListener('fullscreenchange', onChange);
    // A frame later, so the second run of effects during development does not ask twice. An iPhone has no such call.
    const frame = requestAnimationFrame(() => {
      if (document.fullscreenElement) return;
      root.requestFullscreen?.().then(() => { if (gone) exit(); }).catch(() => {});
    });
    return () => {
      gone = true;
      cancelAnimationFrame(frame);
      document.removeEventListener('fullscreenchange', onChange);
      if (entered) exit();
    };
  }, []);
}

/* ---- Printing ---- */

/** Prints one element and nothing else, on a single page as large as it is on screen. */
export function usePrint(): { printing: boolean; print: (node: HTMLElement, title: string) => void } {
  const [printing, setPrinting] = useState(false);
  const stop = useRef<(() => void) | null>(null);
  useEffect(() => () => { stop.current?.(); }, []);
  return {
    printing,
    print(node, title) {
      if (stop.current) return;
      setPrinting(true);
      stop.current = printNode(node, title, () => {
        stop.current = null;
        setPrinting(false);
      });
    },
  };
}

/** Space around the dashboard on paper, in pixels. */
const EDGE = 24;

/** Returns what ends it early and puts everything back. */
function printNode(node: HTMLElement, title: string, onDone: () => void): () => void {
  const root = document.documentElement;
  const { mode } = root.dataset;
  const name = document.title;
  const style = document.createElement('style');
  const path: { el: HTMLElement; top: number }[] = [];
  for (let el = node.parentElement; el && el !== root; el = el.parentElement) path.push({ el, top: el.scrollTop });
  let release: (() => void) | undefined;
  let over = false;

  const finish = () => {
    if (over) return;
    over = true;
    cancelAnimationFrame(frame);
    window.removeEventListener('afterprint', finish);
    window.removeEventListener('pointerdown', finish, true);
    release?.();
    style.remove();
    delete node.dataset.paper;
    for (const { el, top } of path) {
      delete el.dataset.paper;
      el.scrollTop = top;
    }
    document.title = name;
    if (mode === undefined) delete root.dataset.mode;
    else root.dataset.mode = mode;
    // The old colours have to be in place before parts may fade again.
    void root.offsetWidth;
    delete root.dataset.modeChanging;
    onDone();
  };

  const start = () => {
    const { width, height } = node.getBoundingClientRect();
    // At least the width the free layout needs, for a browser that does not let its rules be held.
    const paper = Math.max(window.matchMedia('(min-width: 1000px)').matches ? 1000 : 0, Math.ceil(width) + 2 * EDGE);
    style.textContent = paperCss(width, paper, Math.ceil(height) + 2 * EDGE + 2);
    node.dataset.paper = 'page';
    for (const { el } of path) el.dataset.paper = 'path';
    release = holdQueries();
    document.head.append(style);
    window.addEventListener('afterprint', finish);
    try {
      window.print();
    } catch {
      finish();
    }
    // Not every phone says when printing is over. The next touch of the page does.
    if (!over) window.addEventListener('pointerdown', finish, true);
  };

  // Light on paper. Only the attribute changes, so the member's choice stays saved as it is; the second one stops parts from
  // fading into their new colours (motion.css), which paper would catch halfway.
  root.dataset.modeChanging = '';
  root.dataset.mode = 'light';
  document.title = title;
  let frame = requestAnimationFrame(() => { frame = requestAnimationFrame(start); });
  return finish;
}

/**
 * Paper has a size of its own, and a layout that asks for the window's width would change on it while the charts keep the size
 * they were drawn at. So every such rule keeps the answer it has on screen until printing is over.
 */
function holdQueries(): () => void {
  const held: { media: MediaList; text: string }[] = [];
  const walk = (rules: CSSRuleList) => {
    for (const rule of rules) {
      if (rule instanceof CSSMediaRule) {
        const { media } = rule;
        const text = media.mediaText;
        if (/width|height|orientation|aspect/.test(text) && !text.includes('print')) {
          held.push({ media, text });
          media.mediaText = window.matchMedia(text).matches ? 'all' : 'not all';
        }
      }
      if ('cssRules' in rule) walk(rule.cssRules as CSSRuleList);
    }
  };
  for (const sheet of document.styleSheets) {
    try {
      walk(sheet.cssRules);
    } catch {
      // A sheet of another site cannot be read.
    }
  }
  return () => { for (const { media, text } of held) media.mediaText = text; };
}

/**
 * The app's own buttons, the handles and "show all". They keep their place, so nothing moves. Rows, filters, names and keys of a
 * chart can be plain buttons too; those are content and stay.
 */
export const TOOLS = ['button[data-variant]', 'button[data-way]', 'button[aria-expanded]:not([data-slot])'];

const paperCss = (width: number, paperWidth: number, paperHeight: number) => `
@page { size: ${paperWidth}px ${paperHeight}px; margin: 0; }
@media print {
  html, body { height: auto !important; min-height: 0 !important; margin: 0 !important; overflow: visible !important; background: var(--background) !important; }
  [data-paper="path"] {
    display: block !important; position: static !important; overflow: visible !important;
    width: auto !important; min-width: 0 !important; max-width: none !important; height: auto !important; min-height: 0 !important; max-height: none !important;
    margin: 0 !important; padding: 0 !important; border: 0 !important; box-shadow: none !important; transform: none !important;
  }
  [data-paper="path"] > :not([data-paper]) { display: none !important; }
  [data-paper="page"] { position: relative !important; box-sizing: border-box !important; width: ${width}px !important; max-width: none !important; margin: ${EDGE}px auto !important; }
  [data-paper="page"] li { break-inside: avoid; }
  [data-paper="page"], [data-paper="page"] * { -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; scrollbar-width: none !important; }
  ${TOOLS.map((tool) => `[data-paper="page"] ${tool}`).join(', ')} { visibility: hidden !important; }
}`;
