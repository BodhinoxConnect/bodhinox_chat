import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => { throw new Error('no database in this test'); } }));

import { endedCall, endedCallFromWebhook, LAST_STATUS_LOOK, plivoTime, queueStatusLook, receiptDedupeKey, STATUS_LOOK_GAPS_SECONDS, storeProviderReceipts } from './provider-receipts';

const raw = (change: object = {}) => ({
  callUuid: '90b6eb07-796c-4d86-a4fd-44ed11667ddb', direction: 'inbound', from: '+919812345678', to: '+918012345678',
  initiated: '2027-03-20 14:28:48', answered: '2027-03-20 14:29:00', ended: '2027-03-20 14:32:00', duration: 180, hangupCode: 4000, hangupSource: 'customer',
  ...change,
});

describe('plivoTime', () => {
  it('reads Plivo\'s form as UTC, with or without seconds', () => {
    expect(plivoTime('2027-03-20 14:28:48')?.toISOString()).toBe('2027-03-20T14:28:48.000Z');
    expect(plivoTime('2027-03-20 14:28')?.toISOString()).toBe('2027-03-20T14:28:00.000Z');
    expect(plivoTime('2027-03-20T14:28:48Z')?.toISOString()).toBe('2027-03-20T14:28:48.000Z');
    expect(plivoTime('2027-03-20 14:28:48.123456+00:00')?.toISOString()).toBe('2027-03-20T14:28:48.000Z');
  });

  it.each([null, undefined, '', 'yesterday', 1_800_000_000, '2027-02-30 10:00:00', '2027-03-20 25:00:00', '2027-03-20 14:28:48+05:30', '1999-01-01 00:00:00'])(
    'refuses %s', (value) => { expect(plivoTime(value)).toBeNull(); });
});

describe('endedCall', () => {
  it('keeps ids, numbers as digits, times and codes', () => {
    expect(endedCall(raw())).toEqual({
      callUuid: '90b6eb07-796c-4d86-a4fd-44ed11667ddb', direction: 'inbound', lineNumber: '918012345678', callerNumber: '919812345678',
      initiatedAt: new Date('2027-03-20T14:28:48Z'), answeredAt: new Date('2027-03-20T14:29:00Z'), endedAt: new Date('2027-03-20T14:32:00Z'),
      durationSeconds: 180, hangupCode: 4000, hangupSource: 'customer',
    });
  });

  it('reads a number with a trunk zero or without a plus like the inbound route does', () => {
    expect(endedCall(raw({ to: '08012345678', from: '09812345678' }))).toMatchObject({ lineNumber: '918012345678', callerNumber: '919812345678' });
    expect(endedCall(raw({ to: '918012345678' }))?.lineNumber).toBe('918012345678');
  });

  it('keeps a withheld caller as no number, and still keeps the call', () => {
    for (const from of ['anonymous', '', null, 'Restricted'])
      expect(endedCall(raw({ from }))).toMatchObject({ callerNumber: null, lineNumber: '918012345678' });
  });

  it('never keeps the other party of an outbound call', () => {
    expect(endedCall(raw({ direction: 'outbound', from: '+918012345678', to: '+919812345678' }))).toMatchObject({
      direction: 'outbound', lineNumber: '918012345678', callerNumber: null,
    });
  });

  it('has no line for a dialled value that is not a number', () => {
    expect(endedCall(raw({ to: 'sip:agent@example.test' }))?.lineNumber).toBeNull();
  });

  it('treats an unanswered call as one: no answer time, duration 0', () => {
    expect(endedCall(raw({ answered: null, duration: 0 }))).toMatchObject({ answeredAt: null, durationSeconds: 0 });
    expect(endedCall(raw({ answered: '', duration: '0' }))).toMatchObject({ answeredAt: null, durationSeconds: 0 });
  });

  it('drops an answer time outside the call', () => {
    expect(endedCall(raw({ answered: '2027-03-20 14:00:00' }))?.answeredAt).toBeNull();
    expect(endedCall(raw({ answered: '2027-03-20 15:00:00' }))?.answeredAt).toBeNull();
  });

  it('drops a duration, code or source that does not fit, without dropping the call', () => {
    expect(endedCall(raw({ duration: -1, hangupCode: 1_000_000, hangupSource: 'DROP TABLE; --' }))).toMatchObject({
      durationSeconds: null, hangupCode: null, hangupSource: null,
    });
    expect(endedCall(raw({ duration: 1.5, hangupCode: '4590', hangupSource: 'API Request' }))).toMatchObject({
      durationSeconds: null, hangupCode: 4590, hangupSource: 'api_request',
    });
  });

  it.each([
    ['no call id', { callUuid: null }], ['a call id with other characters', { callUuid: "x'; DROP TABLE" }], ['a short call id', { callUuid: 'abc' }],
    ['another direction', { direction: 'sideways' }], ['no start', { initiated: null }], ['no end', { ended: '' }],
    ['an end before the start', { ended: '2027-03-20 14:00:00' }],
  ])('is null for %s', (_name, change) => {
    expect(endedCall(raw(change))).toBeNull();
  });
});

describe('endedCallFromWebhook', () => {
  const hangup = (change: Record<string, string> = {}) => new Map(Object.entries({
    Event: 'Hangup', CallUUID: '90b6eb07-796c-4d86-a4fd-44ed11667ddb', Direction: 'inbound', From: '+919812345678', To: '+918012345678',
    StartTime: '2027-03-20 14:28:48', AnswerTime: '2027-03-20 14:29:00', EndTime: '2027-03-20 14:32:00', Duration: '180', HangupCauseCode: '4000',
    HangupSource: 'Caller', CallStatus: 'completed', ...change,
  }));

  it('reduces the end of a call', () => {
    expect(endedCallFromWebhook(hangup())).toMatchObject({
      callUuid: '90b6eb07-796c-4d86-a4fd-44ed11667ddb', lineNumber: '918012345678', callerNumber: '919812345678', durationSeconds: 180,
      hangupCode: 4000, hangupSource: 'caller',
    });
  });

  it('ignores every other event', () => {
    for (const Event of ['Ring', 'StartApp', 'hangup', ''])
      expect(endedCallFromWebhook(hangup({ Event }))).toBeNull();
    const none = hangup();
    none.delete('Event');
    expect(endedCallFromWebhook(none)).toBeNull();
  });

  it('ignores an end without a call id, a start or an end time', () => {
    for (const name of ['CallUUID', 'StartTime', 'EndTime']) {
      const without = hangup();
      without.delete(name);
      expect(endedCallFromWebhook(without)).toBeNull();
    }
  });
});

describe('receiptDedupeKey', () => {
  it('is one key per source and call, in the form the table demands', () => {
    const record = receiptDedupeKey('record', 'abcdefgh'), webhook = receiptDedupeKey('webhook', 'abcdefgh');
    expect(record).toMatch(/^[0-9a-f]{64}$/);
    expect(record).not.toBe(webhook);
    expect(receiptDedupeKey('record', 'abcdefgh')).toBe(record);
    expect(receiptDedupeKey('record', 'abcdefgi')).not.toBe(record);
  });
});

describe('storing', () => {
  const tx = (existing: boolean) => {
    const statements: { sql: string; values: unknown[] }[] = [];
    const record = (strings: TemplateStringsArray, values: unknown[]) => statements.push({ sql: strings.join('?'), values });
    return {
      statements,
      client: {
        $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => { record(strings, values); return existing ? [] : [{ id: '11111111-1111-4111-8111-111111111111' }]; },
        $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => { record(strings, values); return 1; },
      } as never,
    };
  };
  const call = endedCall(raw())!;

  it('stores a new receipt with its first look, keyed and laned by the call', async () => {
    const { client, statements } = tx(false);
    expect(await storeProviderReceipts(client, 'record', [call])).toBe(1);
    expect(statements).toHaveLength(2);
    expect(statements[0].sql).toContain('ON CONFLICT (dedupe_key) DO NOTHING');
    expect(statements[0].values).toContain(receiptDedupeKey('record', call.callUuid));
    const [, job] = statements;
    expect(job.sql).toContain('INSERT INTO jobs');
    expect(job.values).toEqual(expect.arrayContaining([
      'voice.status', JSON.stringify({ receiptId: '11111111-1111-4111-8111-111111111111', look: 0 }),
      'voice-status:11111111-1111-4111-8111-111111111111:0', `voice:${call.callUuid}`,
    ]));
  });

  it('queues nothing for a receipt that was already there', async () => {
    const { client, statements } = tx(true);
    expect(await storeProviderReceipts(client, 'webhook', [call, call])).toBe(0);
    expect(statements.every((s) => !s.sql.includes('INSERT INTO jobs'))).toBe(true);
  });

  it('puts no number and no call id of the caller into the job payload', async () => {
    const { client, statements } = tx(false);
    await storeProviderReceipts(client, 'record', [call]);
    const payload = String(statements[1].values[1]);
    expect(payload).not.toContain('9198');
    expect(payload).not.toContain('9180');
  });

  it('gives each look its own key', async () => {
    const { client, statements } = tx(false);
    await queueStatusLook(client, { id: 'r', callUuid: 'abcdefgh' }, 3, new Date('2027-03-20T10:00:00Z'));
    expect(statements[0].values).toEqual(expect.arrayContaining(['voice-status:r:3', 'voice:abcdefgh']));
  });

  it('looks at 1, 3, 7 and 15 minutes after the first look', () => {
    let at = 0;
    expect(STATUS_LOOK_GAPS_SECONDS.map((gap) => (at += gap) / 60)).toEqual([1, 3, 7, 15]);
    expect(LAST_STATUS_LOOK).toBe(4);
  });
});
