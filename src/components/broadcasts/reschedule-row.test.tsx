import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

type Props = Record<string, unknown> & { children?: React.ReactNode };
const h = vi.hoisted(() => ({ buttons: [] as Props[], zone: 'Asia/Kolkata', saved: null as string | null, loaded: true, error: vi.fn(), setTimeZone: vi.fn() }));
vi.mock('@/components/ui/button', () => ({ Button: (p: Props) => { h.buttons.push(p); return null; } }));
vi.mock('@/components/ui/date-picker', () => ({ DatePicker: () => null }));
vi.mock('@/hooks/use-workspace-time', () => ({ useWorkspaceTime: () => ({ timeZone: h.zone, loaded: h.loaded, setTimeZone: h.setTimeZone }) }));
vi.mock('@/lib/broadcasts/campaign-client', () => ({ fetchWorkspaceTimeZone: async () => { if (!h.saved) throw new Error('down'); return h.saved; } }));
vi.mock('sonner', () => ({ toast: { error: h.error } }));

import { RescheduleRow } from './reschedule-row';

const browserZone = process.env.TZ;
const onReschedule = vi.fn();
const row = (value: string) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" timeZone="UTC" messages={{}} onError={() => {}} getMessageFallback={({ key }) => key}>
    <RescheduleRow value={value} onChange={() => {}} busy={false} onReschedule={onReschedule} />
  </NextIntlClientProvider>);
const press = async () => { (h.buttons.at(-1)!.onClick as () => void)(); await new Promise((done) => setTimeout(done)); };

beforeEach(() => { vi.clearAllMocks(); h.buttons = []; h.zone = h.saved = 'Asia/Kolkata'; h.loaded = true; process.env.TZ = 'America/New_York'; });
afterEach(() => { if (browserZone === undefined) delete process.env.TZ; else process.env.TZ = browserZone; });

it('sends the picked time in the workspace zone, not the browser zone, and names the zone', async () => {
  // The browser really is elsewhere: it would read the same time as 14:30 UTC.
  expect(new Date('2026-12-28T09:30').toISOString()).toBe('2026-12-28T14:30:00.000Z');
  expect(row('2026-12-28T09:30')).toContain('Asia/Kolkata');
  await press();
  expect(onReschedule.mock.calls).toEqual([['2026-12-28T04:00:00.000Z']]);
});

it('does not send a time that does not exist in the workspace zone', async () => {
  h.zone = h.saved = 'America/New_York';
  row('2026-03-08T02:30');
  await press();
  expect(onReschedule).not.toHaveBeenCalled();
  expect(h.error).toHaveBeenCalledOnce();
});

it('cannot be pressed before a time is picked or while the workspace zone is still loading', () => {
  row('');
  expect(h.buttons.at(-1)!.disabled).toBe(true);
  h.loaded = false;
  row('2026-12-28T09:30');
  expect(h.buttons.at(-1)!.disabled).toBe(true);
});

it('never sends in a zone that is not the one shown', async () => {
  // The app could not read the zone and shows India time; the workspace is in Dubai.
  h.saved = 'Asia/Dubai';
  row('2026-12-28T09:30');
  await press();
  expect(h.setTimeZone).toHaveBeenCalledWith('Asia/Dubai');
  h.saved = null;
  await press();
  expect(onReschedule).not.toHaveBeenCalled();
  expect(h.error).toHaveBeenCalledTimes(2);
});
