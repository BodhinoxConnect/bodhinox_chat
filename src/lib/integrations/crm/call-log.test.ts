// v2.1-j: the call activity built for a finished or missed WhatsApp call.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildCrmCall, callChatLink, callLogIntent, callPageLink, type CallLogCall } from './call-log';

const at = (second: number) => new Date(Date.UTC(2027, 0, 2, 9, 0, second));
const CONV = '11111111-1111-4111-8111-111111111111';
const CHAT = `https://app.test/inbox?c=${CONV}`;
const base = (over: Partial<CallLogCall> = {}): CallLogCall => ({
  direction: 'inbound', status: 'completed', conversation_id: CONV, started_at: at(0), accepted_at: at(5), ended_at: at(50), duration_seconds: 125, ...over,
});
const missed = (status: string, direction = 'inbound') => base({ status, direction, accepted_at: null, duration_seconds: null });

afterEach(() => vi.unstubAllEnvs());

describe('buildCrmCall', () => {
  it('an answered inbound call: completed, its length from duration_seconds, the outcome, the length and the link', () => {
    const call = buildCrmCall(base(), { recording: false, chatUrl: CHAT });
    expect(call).toEqual({ at: at(0), direction: 'inbound', durationSeconds: 125, completed: true, title: 'Incoming WhatsApp call',
      text: `Outcome: answered\nLength: 2:05\nOpen the chat: ${CHAT}` });
    expect(call).not.toHaveProperty('recordingUrl');
  });

  it('falls back to ended_at - accepted_at when duration_seconds is empty', () => {
    expect(buildCrmCall(base({ duration_seconds: null }), { recording: false, chatUrl: null })).toMatchObject({ durationSeconds: 45, text: 'Outcome: answered\nLength: 0:45' });
    expect(buildCrmCall(base({ duration_seconds: null, ended_at: null }), { recording: false, chatUrl: null }).durationSeconds).toBe(0);
  });

  it.each([['missed', 'missed'], ['rejected', 'declined'], ['failed', 'failed'], ['unknown', 'unclear']])('an unanswered inbound %s call is missed', (status, outcome) => {
    const call = buildCrmCall(missed(status), { recording: true, chatUrl: CHAT });
    expect(call).toMatchObject({ title: 'Missed WhatsApp call', completed: false, durationSeconds: 0, direction: 'inbound' });
    expect(call.text!.split('\n')[0]).toBe(`Outcome: ${outcome}`);
    expect(call.text).not.toContain('Length:');
  });

  it('names outbound calls, answered or not', () => {
    expect(buildCrmCall(missed('missed', 'outbound'), { recording: false, chatUrl: null })).toMatchObject({ title: 'Outgoing WhatsApp call, not answered', direction: 'outbound', completed: false });
    expect(buildCrmCall(base({ direction: 'outbound' }), { recording: false, chatUrl: null })).toMatchObject({ title: 'Outgoing WhatsApp call', completed: true });
  });

  it('an answered call that ended failed or unknown is still answered', () => {
    for (const status of ['failed', 'unknown'])
      expect(buildCrmCall(base({ status }), { recording: false, chatUrl: null })).toMatchObject({ completed: true, title: 'Incoming WhatsApp call', text: 'Outcome: answered\nLength: 2:05' });
  });

  it('adds the recording line only when asked, never a recording URL, and nothing personal', () => {
    const call = buildCrmCall(base(), { recording: true, chatUrl: CHAT });
    expect(call.text!.split('\n').at(-1)).toBe('Recording: play it in the chat in Bodhinox (sign-in needed)');
    expect(call.recordingUrl).toBeUndefined();
    expect(buildCrmCall(base(), { recording: false, chatUrl: CHAT }).text).not.toContain('Recording');
    const plain = buildCrmCall(base(), { recording: true, chatUrl: null });
    expect(`${plain.title}\n${plain.text}`).not.toMatch(/\d{6}|wacid|sdp|meta/i);
  });
});

describe('an AI phone call (ca2-e)', () => {
  const phone = (over: Partial<CallLogCall> = {}) => base({ phone: true, conversation_id: null, ...over });
  const PAGE = `https://app.test/inbox/calls/ai/${CONV}`;

  it('says phone call, links the call and says nothing more', () => {
    expect(buildCrmCall(phone(), { recording: true, chatUrl: PAGE })).toEqual({ at: at(0), direction: 'inbound', durationSeconds: 125, completed: true,
      title: 'Incoming phone call', text: `Outcome: answered\nLength: 2:05\nOpen the call: ${PAGE}\nRecording: play it on the call page in Bodhinox (sign-in needed)` });
  });

  it('names a missed one, one that failed before the answer, and outgoing ones', () => {
    const none = { accepted_at: null, duration_seconds: null };
    const titleOf = (over: Partial<CallLogCall>) => buildCrmCall(phone(over), { recording: false, chatUrl: null }).title;
    expect([titleOf({ ...none, status: 'missed' }), titleOf({ ...none, status: 'failed' }), titleOf({ direction: 'outbound' }), titleOf({ ...none, direction: 'outbound', status: 'missed' })])
      .toEqual(['Missed phone call', 'Missed phone call', 'Outgoing phone call', 'Outgoing phone call, not answered']);
  });

  it('links its page, or nothing without an app address', () => {
    vi.stubEnv('APP_URL', 'https://app.test');
    expect(callPageLink(CONV)).toBe(PAGE);
    vi.stubEnv('APP_URL', '');
    vi.stubEnv('NEXT_PUBLIC_APP_URL', '');
    expect(callPageLink(CONV)).toBeNull();
  });
});

describe('callChatLink', () => {
  it('links the chat, or the calls list without one, and leaves the link out without an app address', () => {
    vi.stubEnv('APP_URL', 'https://app.test');
    expect(callChatLink(CONV)).toBe(CHAT);
    expect(callChatLink(null)).toBe('https://app.test/inbox/calls');
    vi.stubEnv('APP_URL', '');
    vi.stubEnv('NEXT_PUBLIC_APP_URL', '');
    expect(callChatLink(CONV)).toBeNull();
  });
});

it('the send intent has the shape the needs-review list reads', () => {
  expect(callLogIntent('c1', CONV)).toBe(`crm:c1:${CONV}:call_log`);
});
