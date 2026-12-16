// The annotate bar (annotate-pill.tsx): clampPill keeps it inside the window, and its static states with
// the English messages (hint and Done; the note count with Send; Send waiting for a note still saving;
// the labelled grip; the data-khaga-support marker the picker and screenshots skip).
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it } from 'vitest';
import en from '@app-messages';
import { AnnotatePill, clampPill } from './annotate-pill';

const messages = { KhagaSupport: (en as Record<string, unknown>).KhagaSupport } as Record<string, unknown>;
const render = (node: React.ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">{node}</NextIntlClientProvider>,
);
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
const pill = (over: Partial<React.ComponentProps<typeof AnnotatePill>> = {}) => render(
  <AnnotatePill count={0} pending={false} full={false} writing={false} route="team" state="idle" error={null}
    onSend={() => undefined} onDone={() => undefined} {...over} />,
);

describe('clampPill', () => {
  const size = { width: 300, height: 40 };
  const vp = { width: 1000, height: 800 };
  it('leaves a pill inside the window where it is', () => {
    expect(clampPill({ x: 100, y: 200 }, size, vp)).toEqual({ x: 100, y: 200 });
  });
  it('pulls it back from every edge', () => {
    expect(clampPill({ x: 900, y: 200 }, size, vp)).toEqual({ x: 692, y: 200 });
    expect(clampPill({ x: 100, y: 790 }, size, vp)).toEqual({ x: 100, y: 752 });
    expect(clampPill({ x: -50, y: 200 }, size, vp)).toEqual({ x: 8, y: 200 });
    expect(clampPill({ x: 100, y: -20 }, size, vp)).toEqual({ x: 100, y: 8 });
  });
  it('sits at the margin in a window narrower than the pill', () => {
    expect(clampPill({ x: 50, y: 10 }, { width: 400, height: 40 }, { width: 320, height: 600 })).toEqual({ x: 8, y: 10 });
  });
});

describe('annotate bar', () => {
  it('without notes shows the hint and Done, and no Send', () => {
    const html = pill();
    expect(text(html)).toContain('Click anything to add a note');
    expect(text(html)).toContain('Done');
    expect(html).not.toContain('khaga-annotate-send');
  });
  it('with 2 notes shows the count, Send and Done', () => {
    const html = pill({ count: 2 });
    expect(text(html)).toContain('2 notes · Click to add another');
    expect(html).toContain('data-testid="khaga-annotate-send"');
    expect(text(html)).toContain('Send');
    expect(text(html)).toContain('Done');
  });
  it('disables Send while a note is saving', () => {
    const html = pill({ count: 1, pending: true });
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*data-testid="khaga-annotate-send"/);
    expect(text(html)).toContain('Saving…');
  });
  it('hides Send while a note is being written', () => {
    const html = pill({ count: 1, writing: true });
    expect(text(html)).toContain('Write your note');
    expect(html).not.toContain('khaga-annotate-send');
  });
  it('labels the grip and carries the Khaga Support marker', () => {
    const html = pill({ count: 1 });
    expect(html).toContain('aria-label="Move toolbar"');
    expect(html).toContain('data-testid="khaga-pill-grip"');
    expect(html).toMatch(/<div[^>]*data-khaga-support=""[^>]*data-testid="khaga-annotate-bar"/);
  });
});
