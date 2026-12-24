import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

// The popup and its portal need a browser; only the side they are given matters here.
vi.mock('@base-ui/react/dialog', () => {
  const Pass = ({ children }: { children?: React.ReactNode }) => <>{children}</>;
  const Popup = ({ children, ...props }: Record<string, unknown> & { children?: React.ReactNode }) => <div data-side={String(props['data-side'])}>{children}</div>;
  return { Dialog: { Root: Pass, Portal: Pass, Backdrop: () => null, Popup, Close: () => null, Title: Pass, Description: Pass, Trigger: Pass } };
});

import { AppDirection } from '@/components/app-direction';
import { SheetContent } from './sheet';

const sideOf = (dir: 'ltr' | 'rtl', side: 'left' | 'right' | 'top' | 'bottom') =>
  /data-side="(\w+)"/.exec(renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={{}}>
      <AppDirection dir={dir}><SheetContent side={side}>x</SheetContent></AppDirection>
    </NextIntlClientProvider>,
  ))?.[1];

describe('side sheets', () => {
  it('open from the opposite side in a right-to-left language', () => {
    expect((['left', 'right', 'top', 'bottom'] as const).map((side) => sideOf('rtl', side))).toEqual(['right', 'left', 'top', 'bottom']);
  });

  it('stay where they were in every other language', () => {
    for (const side of ['left', 'right', 'top', 'bottom'] as const) expect(sideOf('ltr', side)).toBe(side);
  });
});
