import React, { type KeyboardEvent, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { AppDirection } from '@/components/app-direction';
import { MonthCalendar } from './month-calendar';

beforeEach(() => { vi.stubGlobal('requestAnimationFrame', () => 0); });
afterEach(() => { vi.unstubAllGlobals(); });

type Props = { role?: string; children?: ReactNode; onKeyDown?: (e: KeyboardEvent) => void };

/** Presses a key on the day grid (no browser here: the grid's own handler is called) and returns the day it picks. */
function press(dir: 'ltr' | 'rtl', key: string): string | undefined {
  const onChange = vi.fn();
  let grid: Props | undefined;
  function Probe() {
    const calendar = MonthCalendar({ value: '2026-06-17', onChange }) as ReactElement<Props>;
    grid = (React.Children.toArray(calendar.props.children) as ReactElement<Props>[]).find((c) => c.props.role === 'group')?.props;
    return calendar;
  }
  renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={{}} timeZone="UTC"><AppDirection dir={dir}><Probe /></AppDirection></NextIntlClientProvider>,
  );
  grid!.onKeyDown!({ key, preventDefault: () => {} } as KeyboardEvent);
  return onChange.mock.calls[0]?.[0];
}

const ARROWS = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'];

it('the arrow keys move the chosen day by a day or a week', () => {
  expect(ARROWS.map((key) => press('ltr', key))).toEqual(['2026-06-16', '2026-06-18', '2026-06-10', '2026-06-24']);
});

it('the sideways arrows swap in a right-to-left language, where the next day is on the left', () => {
  expect(ARROWS.map((key) => press('rtl', key))).toEqual(['2026-06-18', '2026-06-16', '2026-06-10', '2026-06-24']);
});
