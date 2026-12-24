import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

type Props = Record<string, unknown> & { children?: React.ReactNode };
const h = vi.hoisted(() => ({ buttons: [] as Props[], zone: 'Asia/Kolkata', loaded: true, error: vi.fn() }));
vi.mock('@/components/ui/button', () => ({ Button: (p: Props) => { h.buttons.push(p); return null; } }));
vi.mock('@/components/ui/date-picker', () => ({ DatePicker: () => null }));
vi.mock('@/hooks/use-workspace-time', () => ({ useWorkspaceTime: () => ({ timeZone: h.zone, loaded: h.loaded }) }));
vi.mock('sonner', () => ({ toast: { error: h.error } }));

import { RescheduleRow } from './reschedule-row';

const browserZone = process.env.TZ;
const onReschedule = vi.fn();
const row = (value: string) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" timeZone="UTC" messages={{}} onError={() => {}} getMessageFallback={({ key }) => key}>
    <RescheduleRow value={value} onChange={() => {}} busy={false} onReschedule={onReschedule} />
  </NextIntlClientProvider>);
const press = () => (h.buttons.at(-1)!.onClick as () => void)();

beforeEach(() => { h.buttons = []; h.zone = 'Asia/Kolkata'; h.loaded = true; process.env.TZ = 'America/New_York'; });
afterEach(() => { if (browserZone === undefined) delete process.env.TZ; else process.env.TZ = browserZone; });

it('sends the picked time in the workspace zone, not the browser zone, and names the zone', () => {
  // The browser really is elsewhere: it would read the same time as 14:30 UTC.
  expect(new Date('2026-12-28T09:30').toISOString()).toBe('2026-12-28T14:30:00.000Z');
  expect(row('2026-12-28T09:30')).toContain('Asia/Kolkata');
  press();
  expect(onReschedule.mock.calls).toEqual([['2026-12-28T04:00:00.000Z']]);
});

it('does not send a time that does not exist in the workspace zone', () => {
  h.zone = 'America/New_York';
  row('2026-03-08T02:30');
  press();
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
