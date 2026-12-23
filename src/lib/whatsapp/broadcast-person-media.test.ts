// v3.1-a: with a file per person, each person gets exactly their own link or no message at all.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DataClient } from '@/lib/data/types';
import type { MessageTemplate } from '@/types';

const mocks = vi.hoisted(() => ({ send: vi.fn(), check: vi.fn(), sign: vi.fn(), guard: vi.fn(), intents: [] as string[] }));
vi.mock('./send-retry-log', () => ({ recordSendRetry: async () => {} }));
vi.mock('./meta-api', async (original) => ({ ...(await original<typeof import('./meta-api')>()), sendTemplateMessage: mocks.send }));
vi.mock('@/lib/storage/server', () => ({ providerMediaUrl: mocks.sign }));
vi.mock('@/lib/jobs/dispatch', () => ({
  dispatchOnce: async (_account: string, key: string, send: () => unknown) => { mocks.intents.push(key); return send(); },
  UncertainDispatchError: class extends Error {},
}));
vi.mock('@/lib/broadcasts/person-media', async (original) => ({
  ...(await original<typeof import('@/lib/broadcasts/person-media')>()), checkPersonMediaLink: mocks.check,
}));
vi.mock('@/lib/send-guard/guard', async (original) => ({
  ...(await original<typeof import('@/lib/send-guard/guard')>()),
  loadActiveSendGuard: async () => ({}), checkSendGuard: mocks.guard, releaseSendGuard: async () => {},
}));
import { deliverBroadcast, type BroadcastPlan } from './broadcast-core';

const updates: { id: unknown; row: Record<string, unknown> }[] = [];
const db = (() => {
  let pending: Record<string, unknown> | null = null;
  const chain = {
    update: (row: Record<string, unknown>) => ((pending = row), chain),
    eq: (field: string, value: unknown) => { if (pending && field === 'id') updates.push({ id: value, row: pending }); pending = null; return chain; },
    select: () => chain, neq: () => chain, in: () => chain,
    then: (resolve: (value: unknown) => unknown) => Promise.resolve({ error: null, count: 0, data: [] }).then(resolve),
  };
  return { from: () => chain } as unknown as DataClient;
})();
const SAMPLE = 'https://cdn.example.org/sample.png';
const link = (i: number) => `https://cdn.example.org/${i}.png`;
type Person = BroadcastPlan['planned'][number];
const person = (i: number, values: Partial<Person> = {}): Person =>
  ({ recipientRowId: `r${i}`, phone: `1202555010${i}`, params: [], clickToken: null, headerMediaUrl: link(i), mediaChecked: true, ...values });
const plan = (planned: Person[], values: Partial<BroadcastPlan> = {}): BroadcastPlan => ({
  broadcastId: 'b', templateName: 't', templateLanguage: 'en', phoneNumberId: 'pn', accessToken: 'x', rejected: 0, planned, personMediaKind: 'image',
  templateRow: { id: 't', name: 't', status: 'APPROVED', body_text: 'Hi', header_type: 'image', header_media_url: SAMPLE } as MessageTemplate, ...values,
});
const options = { accountId: 'acct', assertLease: () => {}, attemptId: 'job' };
const sentLinks = () => mocks.send.mock.calls.map(([args]) => [args.to, args.messageParams?.headerMediaUrl]);
const row = (id: string) => updates.filter((u) => u.id === id).map((u) => u.row);

beforeEach(() => {
  mocks.send.mockReset().mockImplementation(async () => ({ messageId: 'm' }));
  mocks.check.mockReset().mockResolvedValue({ ok: true });
  mocks.sign.mockReset().mockImplementation(async (_account: string, url: string) => `signed:${url}`);
  mocks.guard.mockReset().mockResolvedValue({ kind: 'allow', reserved: false });
  mocks.intents.length = 0; updates.length = 0;
});

describe('a file per person in a dispatch pass', () => {
  it('sends each person their own link as it is, whatever header the campaign or template has', async () => {
    expect(await deliverBroadcast(db, plan([person(0), person(1), person(2)]), { ...options, headerMediaUrl: 'https://cdn.example.org/campaign.png' }))
      .toMatchObject({ sent: 3 });
    expect(sentLinks()).toEqual([0, 1, 2].map((i) => [`1202555010${i}`, link(i)]));
    expect(mocks.sign).not.toHaveBeenCalled();
    expect(mocks.check).not.toHaveBeenCalled();
  });

  it('never sends to a person without a link, and takes no slot, cost or intent for them', async () => {
    const claimCost = vi.fn(async (upcoming: unknown[]) => upcoming.length);
    expect(await deliverBroadcast(db, plan([person(0, { headerMediaUrl: null }), person(1)]), { ...options, claimCost })).toMatchObject({ sent: 1 });
    expect(sentLinks()).toEqual([['12025550101', link(1)]]);
    expect(row('r0')).toEqual([{ status: 'failed', error_message: 'No picture or file link for this person', error_code: -4702, outcome_uncertain_at: null }]);
    expect(mocks.guard).toHaveBeenCalledTimes(1);
    expect(mocks.intents.every((key) => key.includes('r1'))).toBe(true);
    expect(claimCost.mock.calls.map(([upcoming]) => (upcoming as Person[])[0].recipientRowId)).toEqual(['r1']);
  });

  it('checks a link that was not checked yet, once per link, before sending', async () => {
    mocks.check.mockImplementation(async (url: string) => url === link(0) ? { ok: false, final: true, message: 'bad' }
      : url === link(1) ? { ok: false, final: false, message: 'later' } : { ok: true });
    const unchecked = { mediaChecked: false };
    await deliverBroadcast(db, plan([person(0, unchecked), person(1, unchecked), person(2, unchecked), person(3, { ...unchecked, headerMediaUrl: link(2) })]), options);
    expect(row('r0')).toEqual([expect.objectContaining({ status: 'failed', error_message: 'bad', error_code: -4702 })]);
    expect(row('r1')).toEqual([expect.objectContaining({ status: 'failed', error_message: 'later', error_code: null })]);
    expect(row('r2')).toEqual([{ header_media_checked_at: expect.any(String) }, expect.objectContaining({ status: 'sent' })]);
    expect(sentLinks()).toEqual([['12025550102', link(2)], ['12025550103', link(2)]]);
    expect(mocks.check.mock.calls).toEqual([[link(0), 'image'], [link(1), 'image'], [link(2), 'image']]);
  });

  it('stops opening links when their time is up, leaves those people as they are, and does not settle the campaign', async () => {
    const unchecked = { mediaChecked: false };
    const people = [person(0, unchecked), person(1, unchecked), person(2, { ...unchecked, headerMediaUrl: link(0) }), person(3)];
    // One link is always opened; the person sharing it and the one already checked still get their message.
    expect(await deliverBroadcast(db, plan(people), { ...options, linkDeadline: 0 })).toEqual({ throttled: false, sent: 3, linksLeft: ['r1'] });
    expect(mocks.check.mock.calls).toEqual([[link(0), 'image']]);
    expect(sentLinks().map(([, url]) => url)).toEqual([link(0), link(0), link(3)]);
    expect(row('r1')).toEqual([]);
    expect(row('b')).toEqual([]);
  });

  it('leaves a person with a bad link as they are once the campaign was stopped', async () => {
    expect(await deliverBroadcast(db, plan([person(0, { headerMediaUrl: null })]), { ...options, shouldStop: async () => true })).toMatchObject({ stopped: true, sent: 0 });
    expect(updates).toEqual([]);
  });

  it('changes nothing for a campaign with one header for everyone', async () => {
    const shared = [person(0, { headerMediaUrl: undefined, mediaChecked: undefined })];
    await deliverBroadcast(db, plan(shared, { personMediaKind: undefined }), { ...options, headerMediaUrl: 'https://cdn.example.org/campaign.png' });
    await deliverBroadcast(db, plan(shared, { personMediaKind: undefined }), options);
    expect(sentLinks().map(([, url]) => url)).toEqual(['signed:https://cdn.example.org/campaign.png', `signed:${SAMPLE}`]);
    expect(mocks.check).not.toHaveBeenCalled();
  });
});
