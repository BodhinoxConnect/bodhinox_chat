// Backlog 315: the note every member gets while their presence is recorded, and the card of those who may turn it on.
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { expect, it, vi } from 'vitest';

vi.mock('@/hooks/use-workspace-time', () => ({ useWorkspaceTime: () => ({ formatDate: (at: string) => at.slice(0, 10) }) }));

import en from '../../../messages/en.json';
import { PresenceRecordingNoteView, PresenceRecordingView, type RecordingState } from './presence-recording';

const render = (node: ReactNode) => renderToStaticMarkup(<NextIntlClientProvider locale="en" timeZone="UTC" messages={en}>{node}</NextIntlClientProvider>);
const state = (enabled: boolean, over: Partial<RecordingState> = {}): RecordingState =>
  ({ recording: { enabled, since: '2026-12-02T20:00:00Z', changedAt: '2026-12-10T12:00:00Z' }, canManage: false, hasLines: false, ...over });
const card = (value: RecordingState | null) => render(<PresenceRecordingView state={value} busy={false} onChange={() => {}} onDelete={() => {}} />);

it('tells every member while it is on, and nothing otherwise', () => {
  const note = render(<PresenceRecordingNoteView state={state(true)} />);
  for (const text of ['Since 2026-12-02, this workspace records when you have Bodhinox open', 'roles that manage reports can see it']) expect(note).toContain(text);
  for (const value of [null, state(false), { ...state(true), recording: null }]) expect(render(<PresenceRecordingNoteView state={value} />)).toBe('');
});

it('offers the switch only to those who may use it, with what the law can ask of them', () => {
  expect(card(null)).toBe('');
  expect(card(state(true))).toBe('');
  const html = card({ recording: null, canManage: true, hasLines: false });
  for (const text of ['role="switch"', 'aria-checked="false"', 'you must tell or ask your staff', 'deleted after 400 days']) expect(html).toContain(text);
  expect(card(state(true, { canManage: true }))).toContain('aria-checked="true"');
});

it('offers to delete only while it is off and there is something', () => {
  const label = 'Delete recorded times';
  expect(card(state(false, { canManage: true, hasLines: true }))).toContain(label);
  expect(card(state(true, { canManage: true, hasLines: true }))).not.toContain(label);
  expect(card(state(false, { canManage: true }))).not.toContain(label);
});
