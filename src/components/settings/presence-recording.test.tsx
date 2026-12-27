// Backlog 315: the note every member gets while their presence is recorded, and the card of those who may turn it on.
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { expect, it, vi } from 'vitest';

// next/dynamic loads its part later; here it is there at once.
vi.mock('next/dynamic', () => ({ default: () => MemberAvailabilityView }));
vi.mock('@/hooks/use-workspace-time', () => ({ useWorkspaceTime: () => ({ formatDate: (at: string) => at.slice(0, 10) }) }));

import en from '../../../messages/en.json';
import { MemberAvailabilityView } from '@/components/analytics/insights/availability';
import { PresenceRecordingNoteView, PresenceRecordingView, type RecordingState } from './presence-recording';

const render = (node: ReactNode) => renderToStaticMarkup(<NextIntlClientProvider locale="en" timeZone="UTC" messages={en}>{node}</NextIntlClientProvider>);
const state = (enabled: boolean, over: Partial<RecordingState> = {}): RecordingState =>
  ({ recording: { enabled, since: '2026-12-02T20:00:00Z', changedAt: '2026-12-10T12:00:00Z' }, available: true, canManage: false, hasLines: false, ...over });
const card = (value: RecordingState | null) => render(<PresenceRecordingView state={value} busy={false} onChange={() => {}} onDelete={() => {}} />);

it('tells every member while it is on, and nothing otherwise', () => {
  const note = render(<PresenceRecordingNoteView state={state(true)} name="Asha" />);
  for (const text of ['Since 2026-12-02, this workspace records when you have Bodhinox open', 'roles that manage reports can see it']) expect(note).toContain(text);
  for (const value of [null, state(false), { ...state(true), recording: null }]) expect(render(<PresenceRecordingNoteView state={value} name="Asha" />)).toBe('');
});

it('shows the member their own last 7 days, and a short note while something is kept after it was turned off', () => {
  const day = { day: '2026-12-09', online: 3660, away: 0, busy: 0, first: '2026-12-09T09:00:00Z', last: '2026-12-09T10:01:00Z' };
  const own = (enabled: boolean, days: typeof day[]) => ({
    range: { startDay: '2026-12-04', endDay: '2026-12-10', timezone: 'UTC' }, availability: { recording: state(enabled).recording, earlier: false, days },
  });
  const html = render(<PresenceRecordingNoteView state={state(true, { own: own(true, [day]) })} name="Asha" />);
  for (const text of ['Your last 7 days', 'Dec 9, 2026', '1h 1m', 'Export CSV']) expect(html).toContain(text);
  const past = render(<PresenceRecordingNoteView state={state(false, { own: own(false, []) })} name="Asha" />);
  for (const text of ['Recording has been off since 2026-12-10', 'Your last 7 days', 'No time recorded in this period']) expect(past).toContain(text);
  expect(past).not.toContain('Export CSV');
});

it('offers the switch only to those who may use it, with what the law can ask of them', () => {
  expect(card(null)).toBe('');
  expect(card(state(true))).toBe('');
  const html = card({ recording: null, available: true, canManage: true, hasLines: false });
  for (const text of ['role="switch"', 'aria-checked="false"', 'you must tell or ask your staff', 'deleted after 400 days']) expect(html).toContain(text);
  expect(card(state(true, { canManage: true }))).toContain('aria-checked="true"');
});

it('without TEAM_REPORTS_ENABLED shows only what is still on or recorded, and no way to turn it on', () => {
  const without = (enabled: boolean, over: Partial<RecordingState> = {}) => card(state(enabled, { available: false, canManage: true, ...over }));
  expect(without(true)).toContain('aria-checked="true"');
  const kept = without(false, { hasLines: true });
  expect(kept).toContain('Delete recorded times');
  expect(kept).not.toContain('role="switch"');
  expect(without(false)).toBe('');
  expect(card({ recording: null, available: false, canManage: true, hasLines: false })).toBe('');
});

it('offers to delete only while it is off and there is something', () => {
  const label = 'Delete recorded times';
  expect(card(state(false, { canManage: true, hasLines: true }))).toContain(label);
  expect(card(state(true, { canManage: true, hasLines: true }))).not.toContain(label);
  expect(card(state(false, { canManage: true }))).not.toContain(label);
});
