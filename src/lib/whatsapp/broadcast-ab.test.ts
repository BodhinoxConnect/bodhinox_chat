// v1.4-l: one pass over an A/B campaign. Every person gets their own version, whole, under one intent.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DataClient } from '@/lib/data/types';
import type { MessageTemplate } from '@/types';

const h = vi.hoisted(() => ({ send: vi.fn(), thread: vi.fn(), routed: vi.fn(), keys: [] as string[] }));
vi.mock('./meta-api', async (original) => ({ ...(await original<typeof import('./meta-api')>()), sendTemplateMessage: h.send }));
vi.mock('./marketing-route', () => ({
  markBroadcastRoute: vi.fn(),
  sendTemplateRouted: (args: unknown, ctx: unknown) => { h.routed(ctx); return h.send(args); },
}));
vi.mock('@/lib/storage/server', () => ({ providerMediaUrl: async (_a: string, url: string) => `signed:${url}` }));
vi.mock('@/lib/broadcasts/thread-message', () => ({ recordBroadcastThreadMessage: h.thread }));
vi.mock('@/lib/jobs/dispatch', () => ({
  UncertainDispatchError: class extends Error {},
  dispatchOnce: async (_account: string, key: string, send: () => Promise<unknown>) => { h.keys.push(key); return send(); },
}));
import { deliverBroadcast, type BroadcastContent, type BroadcastPlan } from './broadcast-core';
import { MetaApiError } from './meta-api';

const chain: Record<string, unknown> = {};
for (const method of ['update', 'eq', 'neq', 'select']) chain[method] = () => chain;
chain.then = (resolve: (value: unknown) => unknown) => resolve({ error: null, count: 1, data: [] });
const db = { from: () => chain } as unknown as DataClient;

const LINK = { type: 'URL', text: 'Shop', url: 'http://localhost:3000/r/{{1}}' };
const row = (name: string, over: object = {}) => ({ name, status: 'APPROVED', category: 'Marketing', body_text: `${name} {{1}}`, ...over }) as unknown as MessageTemplate;
const A: BroadcastContent = { templateName: 'a', templateLanguage: 'en_US', templateRow: row('a', { header_type: 'image', header_media_url: 'https://x.example/tpl-a.png' }), headerMediaUrl: null };
const B: BroadcastContent = { templateName: 'b', templateLanguage: 'es', templateRow: row('b', { buttons: [LINK], category: 'MARKETING' }), headerMediaUrl: 'https://x.example/b.png', sendExtras: { couponCode: 'B10' } };
const person = (n: number, versionId?: string) => ({ recipientRowId: `r${n}`, phone: `1202555000${n}`, params: [`p${n}`], clickToken: `c${n}`, contactId: `ct${n}`, ...(versionId ? { versionId } : {}) });
const plan = (over: Partial<BroadcastPlan> = {}): BroadcastPlan => ({
  broadcastId: 'bc', templateName: 'a', templateLanguage: 'en_US', templateRow: A.templateRow, phoneNumberId: 'pn', accessToken: 'x', rejected: 0,
  whatsappConfigId: 'cfg', planned: [person(1, 'va'), person(2, 'vb'), person(3, 'va')], versions: new Map([['va', A], ['vb', B]]), ...over,
});
const options = { accountId: 'acct', assertLease: () => {}, attemptId: 'job', retryRejected: true };

beforeEach(() => {
  vi.stubEnv('APP_URL', 'http://localhost:3000');
  h.keys = [];
  h.thread.mockReset();
  h.routed.mockReset();
  h.send.mockReset().mockImplementation(async () => ({ messageId: `wamid.${h.send.mock.calls.length}` }));
});

describe('an A/B pass', () => {
  it('sends each person their own version: template, language, values, header, extras and tracked button', async () => {
    expect(await deliverBroadcast(db, plan(), { ...options, headerMediaUrl: 'https://x.example/job.png' })).toEqual({ throttled: false, sent: 3 });
    const sent = h.send.mock.calls.map(([args]) => args);
    expect(sent.map((s) => [s.to, s.templateName, s.language, s.params[0]])).toEqual([
      ['12025550001', 'a', 'en_US', 'p1'], ['12025550002', 'b', 'es', 'p2'], ['12025550003', 'a', 'en_US', 'p3']]);
    // The job's header link is never used for a version.
    expect(sent[0].messageParams).toEqual({ cards: undefined, headerMediaUrl: 'signed:https://x.example/tpl-a.png' });
    expect(sent[1].messageParams).toEqual({ cards: undefined, couponCode: 'B10', headerMediaUrl: 'signed:https://x.example/b.png', buttonParams: { 0: 'c2' } });
    expect(sent[1].template).toBe(B.templateRow);
    expect(h.routed.mock.calls.map(([ctx]) => ctx.category)).toEqual(['Marketing', 'MARKETING', 'Marketing']);
    expect(h.thread.mock.calls.map(([m]) => [m.templateName, m.contentText, m.mediaUrl])).toEqual([
      ['a', 'a p1', 'https://x.example/tpl-a.png'], ['b', 'b p2', 'https://x.example/b.png'], ['a', 'a p3', 'https://x.example/tpl-a.png']]);
  });

  it('gives each person one intent key, the same as in a campaign without a test', async () => {
    await deliverBroadcast(db, plan(), options);
    const withTest = h.keys;
    h.keys = [];
    await deliverBroadcast(db, plan({ versions: undefined, planned: [person(1), person(2), person(3)] }), { ...options, headerMediaUrl: 'https://x.example/job.png' });
    expect(withTest).toEqual(h.keys);
    expect(h.keys).toEqual(['broadcast:bc:r1:12025550001', 'broadcast:bc:r2:12025550002', 'broadcast:bc:r3:12025550003']);
    // Without versions the campaign's template and the job's header go to everyone.
    expect(h.send.mock.calls.slice(3).map(([s]) => [s.templateName, s.messageParams.headerMediaUrl])).toEqual(Array(3).fill(['a', 'signed:https://x.example/job.png']));
  });

  it('halts before the first send when one version\'s template is unavailable, and names it', async () => {
    const versions = new Map([['va', A], ['vb', { ...B, templateRow: row('b', { status: 'PAUSED' }) }]]);
    expect(await deliverBroadcast(db, plan({ versions }), options)).toEqual({
      throttled: false, sent: 0, halted: 'template_unavailable', haltedTemplate: { name: 'b', language: 'es' } });
    expect(h.send).not.toHaveBeenCalled();
  });

  it('names the version Meta refuses in the middle of a pass', async () => {
    h.send.mockResolvedValueOnce({ messageId: 'wamid.1' }).mockRejectedValueOnce(new MetaApiError('paused', { httpStatus: 400, code: 132015 }));
    expect(await deliverBroadcast(db, plan(), options)).toEqual({
      throttled: false, sent: 1, halted: 'template_unavailable', haltedTemplate: { name: 'b', language: 'es' } });
    expect(h.send).toHaveBeenCalledTimes(2);
  });

  it('never falls back to another version when a person\'s own is missing', async () => {
    await expect(deliverBroadcast(db, plan({ versions: new Map([['va', A]]), planned: [person(2, 'vb')] }), options)).rejects.toMatchObject({ code: 'internal' });
    expect(h.send).not.toHaveBeenCalled();
  });
});
