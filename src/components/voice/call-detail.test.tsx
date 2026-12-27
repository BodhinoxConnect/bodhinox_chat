// ca1-e: the page of one AI call, its row in the Calls list and its transcript, rendered to static markup with the real texts.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: vi.fn() }), notFound: vi.fn() }));
vi.mock('@/hooks/use-workspace-channels', () => ({ useWorkspaceChannels: () => ({ data: null, loading: true, error: false, refresh: vi.fn() }) }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ accountId: 'a', accountRole: 'owner' }) }));
vi.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => vi.fn() }));
vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));

import type { VoiceCallListItem } from '@/lib/voice/call-list';
import { VOICE_REASONS, type VoiceCallDetail, type VoiceTurn } from '@/lib/voice/review';
import type { EndedBy, VoiceStatus } from '@/lib/voice/state';
import en from '../../../messages/en.json';
import { CallDetail, CallDetailView, canPlayRecording, deleteVoiceCallRequest, fetchVoiceCall } from './call-detail';
import { VoiceCallRow, voiceResult, VOICE_RESULTS } from './voice-call-row';
import { clock, fetchTranscript, turnTime, VoiceTranscript, VoiceTurns } from './voice-transcript';

const c = en.Voice.calls;
const p = en.Voice.call;
const ID = '11111111-1111-4111-8111-111111111111';
const item = (over: Partial<VoiceCallListItem> = {}): VoiceCallListItem => ({
  kind: 'voice', id: ID, channel: 'pstn', direction: 'inbound', status: 'completed',
  started_at: '2027-01-01T10:00:00.000Z', answered_at: '2027-01-01T10:00:10.000Z', ended_at: '2027-01-01T10:02:15.000Z', duration_seconds: 125,
  returned: null, contact: { id: 'c', name: 'Asha', phone: '+91 98•••210' }, remote_phone: null, line: { id: 'l', label: 'Front desk' },
  agent: { id: 'g', name: 'Mira' }, confirmation: 'confirmed', started_by: null, recording: 'none', ...over,
});
const detail = (over: Partial<VoiceCallDetail> = {}): VoiceCallDetail => ({
  ...item(), language: 'hi-IN', ended_by: 'caller', reason: 'caller_hung_up', recording_seconds: null, has_transcript: false, past_keeping_time: false, do_not_call: null, can_complain: false,
  can_review: true, can_delete: true, ...over,
});
const running = { status: 'in_progress', ended_at: null, ended_by: null, reason: null, duration_seconds: null } as const;
/** A text that is missing from the catalogue fails the test. */
const render = (node: React.ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={en} timeZone="UTC" onError={(error) => { throw error; }}>{node}</NextIntlClientProvider>);
const row = (over: Partial<VoiceCallListItem> = {}) => render(<table><tbody><VoiceCallRow call={item(over)} /></tbody></table>);
const page = (call: VoiceCallDetail | null, props: Partial<React.ComponentProps<typeof CallDetailView>> = {}) =>
  render(<CallDetailView call={call} problem={null} off={false} busy={false} onReload={() => {}} onGone={() => {}} onDelete={() => {}} {...props} />);
const section = (html: string, title: string) => html.slice(html.indexOf(`>${title}</h2>`)).split('</section>')[0];
const deleteButton = (html: string) => /<button[^>]*data-voice-call-delete[^>]*>/.exec(html)?.[0];

afterEach(() => { vi.unstubAllGlobals(); });

describe('the row of an AI call', () => {
  it('says who called: the contact, else the number, else a hidden number', () => {
    expect(row()).toContain('Asha');
    expect(row({ contact: { id: 'c', name: null, phone: '+91 98•••210' } })).toContain('<bdi dir="ltr">+91 98•••210</bdi>');
    expect(row({ contact: null, remote_phone: '919876543210' })).toContain('<bdi dir="ltr">+919876543210</bdi>');
    expect(row({ contact: null, remote_phone: '+91 98•••210' })).toContain('<bdi dir="ltr">+91 98•••210</bdi>');
    expect(row({ contact: null })).toContain(c.hiddenNumber);
  });

  it('names a test call and its starter, or "Former member", and opens the call page', () => {
    const test = { channel: 'web_test', contact: null, line: null, confirmation: 'not_needed' } as const;
    const html = row({ ...test, started_by: { id: 'u', name: 'Olu' } });
    for (const text of [c.testCall, 'Olu', 'data-voice-badge="test"', `href="/inbox/calls/ai/${ID}"`]) expect(html).toContain(text);
    expect(html).not.toContain(c.hiddenNumber);
    expect(row({ ...test, started_by: { id: 'u', name: null } })).toContain(c.formerMember);
    expect(row({ ...test, started_by: null })).toContain(c.formerMember);
  });

  it('marks every row as AI, and shows each confirmation state', () => {
    for (const confirmation of ['not_needed', 'confirmed', 'waiting', 'not_confirmed', 'cannot_check'] as const) {
      const html = row({ confirmation });
      expect(html).toContain('data-voice-badge="ai"');
      expect(html.includes(c.notConfirmed)).toBe(confirmation === 'not_confirmed');
      expect(html.includes(c.cannotCheck)).toBe(confirmation === 'cannot_check');
    }
  });

  it('has a word for the result of every status', () => {
    const word = (over: Partial<VoiceCallListItem>, reason?: string) => voiceResult(item(over), reason);
    const expected: Record<VoiceStatus, string> = {
      ringing: 'ringing', dialing: 'dialing', in_progress: 'inProgress', completed: 'answered', missed: 'missed', failed: 'endedTechnical', unknown: 'unknown',
    };
    for (const [status, result] of Object.entries(expected)) {
      expect(word({ status: status as VoiceStatus })).toBe(result);
      expect(row({ status: status as VoiceStatus })).toContain(c.results[result as keyof typeof c.results]);
    }
    expect(word({ status: 'failed', answered_at: null })).toBe('notAnsweredTechnical');
    // ca3-c: a call we make that was busy is no technical problem.
    expect(word({ status: 'failed', answered_at: null, direction: 'outbound' }, 'busy')).toBe('notConnected');
    expect(word({ status: 'failed', direction: 'outbound' })).toBe('endedTechnical');
    expect(word({ status: 'missed', channel: 'web_test' })).toBe('testNotStarted');
    expect(word({ status: 'missed', channel: 'web_test' }, 'test_cancelled')).toBe('testCancelled');
    expect(word({ status: 'missed' }, 'test_cancelled')).toBe('missed');
    expect(Object.keys(c.results).sort()).toEqual([...VOICE_RESULTS].sort());
  });

  it('says "Not returned" only for a missed call nobody returned', () => {
    expect(row({ status: 'missed', returned: false })).toContain('data-call-not-returned');
    expect(row({ status: 'missed', returned: true })).not.toContain('data-call-not-returned');
    expect(row()).not.toContain('data-call-not-returned');
  });

  it('shows a name as text, whatever it holds', () => {
    const html = row({ contact: { id: 'c', name: '<img src=x onerror=alert(1)>', phone: null } });
    expect(html).toContain('&lt;img');
    expect(html).not.toContain('<img');
  });
});

describe('the call page', () => {
  it('shows the details in words, and no raw code', () => {
    const html = page(detail());
    for (const text of ['Asha', 'Front desk', 'Mira', en.Voice.agentCalls.languages['hi-IN'], '2 min 5 s', c.results.answered, p.endedByValues.caller, p.reasons.caller_hung_up])
      expect(html).toContain(text);
    for (const code of ['caller_hung_up', 'hi-IN', 'pstn']) expect(html).not.toContain(code);
    // A language that is no longer offered still has a name.
    expect(page(detail({ language: 'ta-IN' }))).toContain('Tamil');
  });

  it('has a sentence for every end reason and for who ended the call', () => {
    for (const reason of [...VOICE_REASONS, 'technical'] as const) expect(page(detail({ reason }))).toContain(p.reasons[reason]);
    expect(Object.keys(p.reasons).sort()).toEqual([...VOICE_REASONS, 'technical'].sort());
    const by: EndedBy[] = ['caller', 'agent', 'limit', 'staff', 'service', 'provider', 'sweep'];
    for (const ended_by of by) expect(page(detail({ ended_by }))).toContain(p.endedByValues[ended_by]);
    expect(page(detail({ ended_by: 'caller', direction: 'outbound' }))).toContain(p.endedByValues.person);
  });

  it('names a deleted agent, a cancelled test and an unconfirmed call', () => {
    expect(page(detail({ agent: null }))).toContain(p.deletedAgent);
    // A call that never reached an agent had none to delete, whatever stopped it first.
    for (const reason of ['no_agent', 'line_paused', 'line_off', 'plan_off'] as const)
      expect(page(detail({ agent: null, reason, status: 'missed', answered_at: null }))).not.toContain(p.deletedAgent);
    // A test always has one, answered or not.
    expect(page(detail({ agent: null, channel: 'web_test', status: 'missed', answered_at: null, reason: 'test_cancelled' }))).toContain(p.deletedAgent);
    const test = page(detail({ channel: 'web_test', status: 'missed', answered_at: null, reason: 'test_cancelled', contact: null, line: null, started_by: { id: 'u', name: 'Olu' } }));
    expect(test).toContain(c.results.testCancelled);
    expect(test).toContain('Olu');
    expect(test).not.toContain(`>${p.line}<`);
    expect(page(detail({ confirmation: 'not_confirmed' }))).toContain(p.notConfirmedHint);
    expect(page(detail({ confirmation: 'cannot_check' }))).toContain(p.cannotCheckHint);
  });

  it('says what there is of the recording, and never claims one existed after the keeping time', () => {
    const recording = (over: Partial<VoiceCallDetail>) => section(page(detail(over)), p.recording.title);
    expect(recording({})).toContain(p.recording.none);
    const past = recording({ past_keeping_time: true });
    expect(past).toContain(p.pastKeeping);
    expect(past).not.toContain(p.recording.none);
    const pending = recording({ recording: 'pending' });
    expect(pending).toContain(p.recording.pending);
    expect(pending).toContain('data-voice-call-refresh');
    expect(recording({ recording: 'failed' })).toContain(p.recording.failed);
    expect(recording({ ...running })).toContain(p.recording.later);
    const ready = recording({ recording: 'ready', recording_seconds: 125 });
    expect(ready).toContain('data-call-recording-play');
    expect(ready).toContain('2 min 5 s');
    // Nothing plays, and nothing is asked for, before Play is pressed.
    expect(ready).not.toContain('<audio');
    expect(ready).not.toContain('/api/voice');
  });

  it('says so when the browser cannot play the recording', () => {
    vi.stubGlobal('document', { createElement: () => ({ canPlayType: () => '' }) });
    expect(canPlayRecording()).toBe(false);
    const html = page(detail({ recording: 'ready' }));
    expect(html).toContain(p.recording.unsupported);
    expect(html).not.toContain('data-call-recording-play');
    vi.stubGlobal('document', { createElement: () => ({ canPlayType: () => 'probably' }) });
    expect(canPlayRecording()).toBe(true);
  });

  it('offers the transcript behind a button, or says why there is none', () => {
    const transcript = (over: Partial<VoiceCallDetail>) => section(page(detail(over)), p.transcript.title);
    expect(transcript({ has_transcript: true })).toContain('data-voice-transcript-toggle');
    expect(transcript({})).toContain(p.transcript.none);
    expect(transcript({ past_keeping_time: true })).toContain(p.pastKeeping);
    expect(transcript({ ...running })).toContain(p.transcript.later);
  });

  it('keeps recording and transcript from a member who may not review, even when there are some', () => {
    const html = page(detail({ can_review: false, recording: 'ready', has_transcript: true }));
    expect(html).toContain(p.noReview);
    expect(html).not.toContain('data-call-recording-play');
    expect(html).not.toContain('data-voice-transcript-toggle');
  });

  it('shows Delete to those who may, and off with the reason while the call runs', () => {
    expect(deleteButton(page(detail({ can_delete: false })))).toBeUndefined();
    expect(deleteButton(page(detail()))).not.toContain('disabled=""');
    const live = page(detail({ ...running }));
    expect(deleteButton(live)).toContain('disabled=""');
    expect(deleteButton(live)).toContain('aria-describedby="voice-call-delete-why"');
    expect(live).toContain(p.delete.running);
  });

  it('tells a call it never found from one that was deleted meanwhile, and from voice being off', () => {
    const never = page(null, { problem: 'gone' });
    expect(never).toContain(p.notFound);
    expect(never).toContain('href="/inbox/calls"');
    const deleted = page(detail(), { problem: 'gone' });
    expect(deleted).toContain(p.deleted);
    expect(deleted).not.toContain('Asha');
    expect(page(detail(), { problem: 'gone', off: true })).toContain(p.off);
    expect(page(null, { problem: 'forbidden' })).toContain(p.forbidden);
    expect(page(null, { problem: 'failed' })).toContain(p.failed);
  });

  it('starts by loading', () => {
    expect(render(<CallDetail callId={ID} />)).toContain('data-voice-call-loading');
  });
});

describe('the transcript', () => {
  const turn = (over: Partial<VoiceTurn> = {}): VoiceTurn => ({ seq: 0, speaker: 'caller', content: 'Hello', language: 'en-IN', started_ms: 12_000, interrupted: false, ...over });
  const turns = (list: VoiceTurn[], call = detail()) => render(<VoiceTurns turns={list} call={call} />);

  it('counts the time from the answer, as the audio does', () => {
    const answered = { started_at: '2027-01-01T10:00:00.000Z', answered_at: '2027-01-01T10:00:10.000Z' };
    expect(turnTime(12_000, answered)).toBe(2_000);
    // Never below zero.
    expect(turnTime(9_000, answered)).toBe(0);
    expect(turnTime(9_000, { ...answered, answered_at: null })).toBe(9_000);
    expect(turnTime(null, answered)).toBeNull();
    expect([5_900, 760_000, 3_723_000].map(clock)).toEqual(['0:05', '12:40', '1:02:03']);
  });

  it('is an ordered list with the speaker in words, the time, the language and the interruption', () => {
    const html = turns([turn(), turn({ seq: 1, speaker: 'agent', content: 'नमस्ते', language: 'hi-IN', started_ms: null, interrupted: true })]);
    expect(html).toMatch(/^<ol/);
    for (const text of [p.transcript.speakers.caller, p.transcript.speakers.agent, '0:02', 'lang="hi-IN"', 'dir="auto"', p.transcript.interrupted]) expect(html).toContain(text);
    // A turn without a time shows none, never 0:00.
    expect(html).not.toContain('0:00');
  });

  it('shows what a caller said as plain text: no HTML, no Markdown, no link', () => {
    const html = turns([turn({ content: '<script>alert(1)</script> [pay](https://evil.example) **now** https://evil.example' })]);
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('[pay](https://evil.example) **now** https://evil.example');
    for (const tag of ['<script', '<a ', '<strong']) expect(html).not.toContain(tag);
  });

  it('reads nothing until it is asked to', () => {
    const html = render(<VoiceTranscript callId={ID} call={detail()} onGone={() => {}} />);
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('data-voice-turns');
  });
});

describe('requests', () => {
  const reply = (status: number, body: unknown = {}) => vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async () => Response.json(body, { status }));
  const offline = async () => { throw new Error('offline'); };

  it('reads a call and names why it could not', async () => {
    const ok = reply(200, detail());
    expect(await fetchVoiceCall(ok, ID)).toMatchObject({ id: ID });
    expect(ok.mock.calls[0][0]).toBe(`/api/voice/calls/${ID}`);
    for (const [status, problem] of [[404, 'gone'], [403, 'forbidden'], [500, 'failed'], [429, 'failed']] as const) expect(await fetchVoiceCall(reply(status), ID)).toBe(problem);
    expect(await fetchVoiceCall(offline, ID)).toBe('failed');
  });

  it('deletes a call and tells the refusals apart', async () => {
    const ok = reply(200, { deleted: true });
    expect(await deleteVoiceCallRequest(ok, ID)).toBe('deleted');
    expect(ok.mock.calls[0]).toEqual([`/api/voice/calls/${ID}`, { method: 'DELETE' }]);
    for (const [status, result] of [[404, 'gone'], [409, 'running'], [403, 'failed'], [500, 'failed']] as const) expect(await deleteVoiceCallRequest(reply(status), ID)).toBe(result);
    expect(await deleteVoiceCallRequest(offline, ID)).toBe('failed');
  });

  it('reads the transcript a page at a time', async () => {
    const ok = reply(200, { turns: [], next_seq: 500 });
    expect(await fetchTranscript(ok, ID, null)).toEqual({ turns: [], next_seq: 500 });
    await fetchTranscript(ok, ID, 500);
    expect(ok.mock.calls.map(([url]) => url)).toEqual([`/api/voice/calls/${ID}/transcript`, `/api/voice/calls/${ID}/transcript?from_seq=500`]);
    expect(await fetchTranscript(reply(404), ID, null)).toBe('gone');
    expect(await fetchTranscript(reply(500), ID, null)).toBe('failed');
    expect(await fetchTranscript(offline, ID, null)).toBe('failed');
  });
});
