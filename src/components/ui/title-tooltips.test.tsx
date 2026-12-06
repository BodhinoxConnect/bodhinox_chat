import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { repeatsVisibleText, TitleTooltips } from './title-tooltips';

type Fake = { innerText: string; scrollWidth: number; clientWidth: number; overflow: string; querySelectorAll: () => Fake[] };
const el = (innerText: string, opts: { cut?: boolean; children?: Fake[] } = {}): Fake => ({
  innerText,
  scrollWidth: opts.cut ? 200 : 100,
  clientWidth: 100,
  overflow: opts.cut ? 'hidden' : 'visible',
  querySelectorAll: () => opts.children ?? [],
});
const asEl = (fake: Fake) => fake as unknown as HTMLElement;

afterEach(() => vi.unstubAllGlobals());

describe('TitleTooltips', () => {
  it('renders nothing on the server: it is headless until hovered', () => {
    expect(renderToStaticMarkup(<TitleTooltips />)).toBe('');
  });

  it('skips a hint that only repeats the words on screen, unless they are cut off', () => {
    vi.stubGlobal('getComputedStyle', (node: Fake) => ({ overflow: node.overflow }));
    expect(repeatsVisibleText(asEl(el('Mark all as read')), 'mark all  as read')).toBe(true);
    expect(repeatsVisibleText(asEl(el('Mark all as read', { cut: true })), 'Mark all as read')).toBe(false);
    expect(repeatsVisibleText(asEl(el('Sara', { children: [el('Sara Khan', { cut: true })] })), 'Sara')).toBe(false);
  });

  it('shows a hint that adds something: an icon-only control or different words', () => {
    vi.stubGlobal('getComputedStyle', (node: Fake) => ({ overflow: node.overflow }));
    expect(repeatsVisibleText(asEl(el('')), 'Notifications')).toBe(false);
    expect(repeatsVisibleText(asEl(el('3')), 'Notifications (3 unread)')).toBe(false);
  });
});
