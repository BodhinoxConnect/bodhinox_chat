// useFormatter: next-intl's own formatter without a region, the region's dates and numbers with one.
// No DOM here: `h.browser` makes useSyncExternalStore read the browser snapshot, as it does after hydration.
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ browser: true, base: null as unknown }));
vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  const useSyncExternalStore = (_subscribe: unknown, browser: () => unknown, server: () => unknown) => (h.browser ? browser() : server());
  return { ...actual, default: { ...actual, useSyncExternalStore }, useSyncExternalStore };
});
vi.mock('next-intl', async (importOriginal) => {
  const actual = await importOriginal<typeof import('next-intl')>();
  return { ...actual, useFormatter: () => (h.base = actual.useFormatter()) };
});

import { enableRegionFormats, REGION_COOKIE } from './region';
import { useFormatter } from './use-formatter';

const now = new Date('2026-12-16T09:15:00Z');
let same = false;

function Probe() {
  const format = useFormatter();
  // eslint-disable-next-line react-hooks/globals -- the test reads the identity after the render
  same = format === h.base;
  return (
    <p>{[format.number(1234567.89), format.dateTime(now, { hour: 'numeric', minute: '2-digit' }), format.relativeTime(new Date(now.getTime() - 300_000), now)].join('|')}</p>
  );
}
const app = <NextIntlClientProvider locale="es" timeZone="Asia/Kolkata" messages={{}}><Probe /></NextIntlClientProvider>;

const show = () => renderToStaticMarkup(app);
let leave = () => {};
const region = (value: string) => { vi.stubGlobal('document', { cookie: `${REGION_COOKIE}=${value}` }); leave = enableRegionFormats(); };

afterEach(() => { leave(); h.browser = true; vi.unstubAllGlobals(); });

it('returns the very same object as next-intl without a region', () => {
  expect(show()).toBe('<p>1.234.567,89|14:45|hace 5 minutos</p>');
  expect(same).toBe(true);
});

it('writes numbers and dates for the region in the provider time zone; relative times keep the language', () => {
  region('en-IN');
  expect(show()).toBe('<p>12,34,567.89|2:45 pm|hace 5 minutos</p>');
  expect(same).toBe(false);
});

it('renders the plain format on the server, so the HTML matches at hydration', () => {
  region('en-IN');
  h.browser = false;
  expect(show()).toContain('1.234.567,89|14:45');
});
