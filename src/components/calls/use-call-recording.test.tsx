// v2.0-e the call recording UI rendered to static markup: the call bar control, the player and the settings form, with
// the build switch on and off. The recording flow itself is in src/lib/calls/recorder.test.ts.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const auth = vi.hoisted(() => ({ role: 'agent' as string | null }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ accountRole: auth.role }) }));
vi.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => async () => true }));

import en from '../../../messages/en.json';
import es from '../../../messages/es.json';
import ko from '../../../messages/ko.json';
import pt from '../../../messages/pt.json';
import { CallRecordingCard, CallRecordingForm } from '@/components/settings/numbers/call-recording-card';
import { recordingStore, type RecordingState } from '@/lib/calls/recorder';
import { RecordingPlayer } from './call-history/recording-player';
import { RecordingControl } from './recording-control';

const r = en.Calls.recording;
const render = (node: React.ReactNode) =>
  renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={en} timeZone="UTC">{node}</NextIntlClientProvider>);
const switchOn = (on: boolean) => {
  vi.stubEnv('NEXT_PUBLIC_WHATSAPP_CALLING_ENABLED', 'true');
  vi.stubEnv('NEXT_PUBLIC_WHATSAPP_CALL_RECORDING_ENABLED', on ? 'true' : '');
};
const ready = { status: 'ready' as const, duration_seconds: 65, partial: false };
const settings = { mode: 'off' as const, retention_days: 90, consent_confirmed_at: null, notice_enabled: false, notice_text: null, transcripts_enabled: false };

beforeEach(() => { auth.role = 'agent'; switchOn(true); });
afterEach(() => { recordingStore.set('c1', 'idle'); vi.unstubAllEnvs(); });

describe('call recording UI', () => {
  it('shows each recording state in the call bar, and nothing when idle or switched off', () => {
    const control = (state: RecordingState) => { recordingStore.set('c1', state); return render(<RecordingControl callId="c1" />); };
    expect(control('idle')).toBe('');
    const labels: [RecordingState, string][] = [['ask', r.record], ['recording', r.recording], ['paused', r.paused], ['failed', r.notRecording]];
    for (const [state, label] of labels) {
      expect(control(state)).toContain(`data-call-recording="${state}"`);
      expect(control(state)).toContain(label);
    }
    switchOn(false);
    expect(control('recording')).toBe('');
  });

  it('offers Play to agents and up, Delete to admins only, and mounts no audio before Play', () => {
    const player = (recording: React.ComponentProps<typeof RecordingPlayer>['call']['recording']) => render(<RecordingPlayer call={{ id: 'c1', recording }} />);
    expect(player(ready)).toContain(r.play);
    expect(player(ready)).toContain('1 min 5 s');
    expect(player(ready)).not.toContain('<audio');
    expect(player(ready)).not.toContain('data-call-recording-delete');
    expect(player(ready)).not.toContain(r.partial);
    expect(player({ ...ready, partial: true })).toContain(r.partial);
    expect(player({ ...ready, status: 'processing' })).toContain(r.preparing);
    expect(player({ ...ready, status: 'processing' })).not.toContain(r.play);
    auth.role = 'admin';
    expect(player(ready)).toContain('data-call-recording-delete');
    for (const role of ['viewer', null]) { auth.role = role; expect(player(ready)).toBe(''); }
    auth.role = 'owner';
    expect(player(null)).toBe('');
    expect(player(undefined)).toBe('');
    switchOn(false);
    expect(player(ready)).toBe('');
  });

  it('asks for the customer confirmation only while recording is on without one', () => {
    const form = (over: Partial<React.ComponentProps<typeof CallRecordingForm>['initial']> = {}) => render(<CallRecordingForm initial={{ ...settings, ...over }} />);
    expect(form()).toContain(r.settings.title);
    expect(form()).not.toContain(r.settings.consent);
    expect(form({ mode: 'all' })).toContain(r.settings.consent);
    expect(form({ mode: 'all', consent_confirmed_at: '2027-01-01T00:00:00.000Z' })).not.toContain(r.settings.consent);
    expect(form()).not.toContain('call-recording-notice');
    expect(form({ notice_enabled: true, notice_text: 'We record' })).toContain('We record');
    switchOn(false);
    expect(render(<CallRecordingCard canEdit />)).toBe('');
  });

  it('offers to write out calls only where the server can do it (v2.0-e2)', () => {
    expect(render(<CallRecordingForm initial={settings} />)).not.toContain(r.settings.transcripts);
    const form = render(<CallRecordingForm initial={settings} transcriptsAvailable />);
    expect(form).toContain(r.settings.transcripts);
    expect(form).toContain(r.settings.transcriptsHint);
  });

  it('is translated with the same keys in every language', () => {
    const keys = (value: object): string[] => Object.entries(value).flatMap(([k, v]) => (typeof v === 'string' ? [k] : keys(v).map((x) => `${k}.${x}`)));
    for (const messages of [es, ko, pt]) expect(keys(messages.Calls.recording)).toEqual(keys(r));
  });
});
