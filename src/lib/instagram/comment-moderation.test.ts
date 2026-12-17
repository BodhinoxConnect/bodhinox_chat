// igp-d: the moderation service and job with the database, Graph and the send ledger mocked
// (comment-moderation.integration.test.ts runs them on PostgreSQL).
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MetaApiError } from '@/lib/whatsapp/meta-api';

const ACCOUNT = '11111111-1111-4111-8111-111111111111', ROW = '33333333-3333-4333-8333-333333333333', IG = '44444444-4444-4444-8444-444444444444';
const SCOPES = ['instagram_business_basic', 'instagram_business_manage_comments'];
const h = vi.hoisted(() => ({
  action: null as Record<string, unknown> | null, secret: null as Record<string, unknown> | null, settled: [] as unknown[][], audits: [] as unknown[][], intent: true,
  dispatch: vi.fn(), reply: vi.fn(), hide: vi.fn(), remove: vi.fn(), media: vi.fn(), list: vi.fn(), state: vi.fn(),
}));
vi.mock('./graph', async (original) => ({
  ...(await original<typeof import('./graph')>()), replyToComment: h.reply, setCommentHidden: h.hide, deleteComment: h.remove,
  setMediaCommentsEnabled: h.media, listMediaComments: h.list, getMediaCommentsEnabled: h.state,
}));
vi.mock('@/lib/jobs/dispatch', () => {
  class UncertainDispatchError extends Error { constructor() { super('uncertain'); this.name = 'UncertainDispatchError'; } }
  return { UncertainDispatchError, dispatchOnce: h.dispatch };
});
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: (v: string) => v }));
vi.mock('@/lib/billing/entitlements', () => ({ requireFeature: async () => undefined, PlanLimitError: class extends Error {} }));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({}), getPrisma: () => ({}) }));
vi.mock('@/lib/db/tenant', () => ({
  withTenant: async (_ctx: unknown, work: (tx: unknown) => unknown) => work({
    $queryRaw: async (s: TemplateStringsArray) => {
      const sql = s.join('?');
      if (sql.includes('FROM outbound_intents')) return h.intent ? [{ id: ROW }] : [];
      if (sql.includes('access_token_enc')) return h.secret ? [h.secret] : [];
      if (sql.includes('FROM instagram_comment_actions') && sql.includes('DISTINCT ON')) return [];
      if (sql.includes('FROM instagram_comment_actions')) return h.action ? [h.action] : [];
      return [{ status: 'active' }];
    },
    $executeRaw: async (s: TemplateStringsArray, ...values: unknown[]) => {
      if (s.join('?').includes('audit_logs')) h.audits.push(values);
      else h.settled.push(values.slice(0, 3));
      return 1;
    },
  }),
}));

import { UncertainDispatchError } from '@/lib/jobs/dispatch';
import { handleCommentActionJob, listModerationComments } from './comment-moderation';
import { InstagramGraphInputError } from './graph';
import { handleInstagramJob, INSTAGRAM_COMMENT_ACTION_JOB } from './jobs';

const GRAPH = [h.reply, h.hide, h.remove, h.media];
const job = () => handleCommentActionJob(ACCOUNT, { accountId: ACCOUNT, actionId: ROW });

beforeEach(() => {
  vi.unstubAllEnvs();
  vi.stubEnv('INSTAGRAM_ENABLED', 'true');
  vi.stubEnv('INSTAGRAM_COMMENT_MODERATION_ENABLED', 'true');
  vi.stubEnv('INSTAGRAM_APP_ID', '1234567890');
  vi.stubEnv('INSTAGRAM_APP_SECRET', 'test-only-ig-secret');
  vi.stubEnv('INSTAGRAM_WEBHOOK_VERIFY_TOKEN', 'test-only-verify');
  vi.stubEnv('APP_URL', 'https://app.example.test');
  for (const fn of [...GRAPH, h.dispatch, h.list, h.state]) fn.mockReset().mockResolvedValue(undefined);
  h.reply.mockResolvedValue({ replyId: '777' });
  h.dispatch.mockImplementation(async (_a: string, _k: string, send: () => Promise<unknown>) => send());
  h.settled = [];
  h.audits = [];
  h.intent = true;
  h.action = { id: ROW, instagram_account_id: IG, media_id: '18', comment_id: '17', action: 'hide', reply_text: null, status: 'queued', requested_by: IG };
  h.secret = { ig_user_id: '900', username: 'Shop', access_token_enc: 'tok', status: 'active', scopes: SCOPES, connection_kind: 'unified' };
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

describe('the job', () => {
  it.each([
    ['reply', { reply_text: 'Thanks' }, h.reply, ['17', 'tok', 'Thanks'], '777'],
    ['hide', {}, h.hide, ['17', 'tok', true], null],
    ['unhide', {}, h.hide, ['17', 'tok', false], null],
    ['delete', {}, h.remove, ['17', 'tok'], null],
    ['comments_off', { comment_id: null }, h.media, ['18', 'tok', false], null],
    ['comments_on', { comment_id: null }, h.media, ['18', 'tok', true], null],
  ])('%s makes exactly its own call and settles done', async (action, over, fn, args, resultId) => {
    Object.assign(h.action!, { action }, over);
    await job();
    expect(h.dispatch).toHaveBeenCalledExactlyOnceWith(ACCOUNT, `ig-comment-action:${ROW}`, expect.any(Function));
    expect(fn).toHaveBeenCalledExactlyOnceWith(...args);
    for (const other of GRAPH) if (other !== fn) expect(other).not.toHaveBeenCalled();
    expect(h.settled).toEqual([['done', null, resultId]]);
    expect(h.audits).toEqual([[ACCOUNT, IG, `instagram.comment.${action}.done`, ROW, JSON.stringify({ error_code: null })]]);
  });

  it.each([
    ['a refusal', new MetaApiError('x', { httpStatus: 400, code: 100 }), 'failed', 'meta_rejected'],
    ['an expired token', new MetaApiError('x', { httpStatus: 400, code: 190 }), 'failed', 'token_invalid'],
    ['a rate limit', new MetaApiError('x', { httpStatus: 400, code: 4 }), 'failed', 'rate_limited'],
    ['a refused input', new InstagramGraphInputError(), 'failed', 'invalid'],
    ['staging', Object.assign(new Error('x'), { name: 'StagingSendRefusedError' }), 'failed', 'staging_refused'],
    ['an uncertain send', new UncertainDispatchError(), 'unknown', 'outcome_unknown'],
    ['any other error', new Error('connection lost after the call'), 'unknown', 'outcome_unknown'],
  ])('settles %s and never throws', async (_name, error, status, code) => {
    h.dispatch.mockRejectedValue(error);
    await expect(job()).resolves.toBeUndefined();
    expect(h.settled).toEqual([[status, code, null]]);
  });

  it('lets the job retry when it failed before an intent was claimed: nothing was sent', async () => {
    h.intent = false;
    h.dispatch.mockRejectedValue(new Error('pool timeout'));
    await expect(job()).rejects.toThrow('pool timeout');
    expect(h.settled).toEqual([]);
  });

  it('calls nothing when switched off, without the account, its token or the permission, or for a settled row', async () => {
    vi.stubEnv('INSTAGRAM_COMMENT_MODERATION_ENABLED', '');
    await job();
    vi.stubEnv('INSTAGRAM_COMMENT_MODERATION_ENABLED', 'true');
    vi.stubEnv('INSTAGRAM_ENABLED', '');
    await job();
    vi.stubEnv('INSTAGRAM_ENABLED', 'true');
    h.secret!.scopes = ['instagram_business_basic'];
    await job();
    h.secret!.status = 'disconnected';
    await job();
    h.secret = null;
    await job();
    expect(h.settled.map((s) => s[1])).toEqual(['disabled', 'disabled', 'permission_missing', 'account_unavailable', 'account_unavailable']);
    h.settled = [];
    h.action!.status = 'unknown';
    await job();
    h.action = null;
    await job();
    await handleCommentActionJob(ACCOUNT, { actionId: 'not-a-uuid' });
    expect(h.settled).toEqual([]);
    expect(h.dispatch).not.toHaveBeenCalled();
    for (const fn of GRAPH) expect(fn).not.toHaveBeenCalled();
  });

  it('is routed from the Instagram job dispatcher, in its own workspace only', async () => {
    await handleInstagramJob(ACCOUNT, INSTAGRAM_COMMENT_ACTION_JOB, { accountId: ACCOUNT, actionId: ROW });
    expect(h.hide).toHaveBeenCalledOnce();
    await expect(handleInstagramJob(ACCOUNT, INSTAGRAM_COMMENT_ACTION_JOB, { accountId: IG, actionId: ROW })).rejects.toThrow('Instagram job tenant mismatch');
  });
});

describe('the list', () => {
  const actor = { accountId: ACCOUNT, userId: ROW, role: 'admin' as const };
  const row = (id: string, over: Record<string, unknown>) =>
    ({ id, text: 'customer words', username: 'fan', fromId: '5', hidden: false, timestamp: null, likeCount: 0, replies: [], ...over });

  it('marks the account\'s own comments, hides author ids and logs nothing', async () => {
    const logs = (['log', 'info', 'warn', 'error'] as const).map((name) => vi.spyOn(console, name).mockClear().mockImplementation(() => undefined));
    h.list.mockResolvedValue({ next: null, comments: [
      row('1', { fromId: '900' }), row('2', { fromId: null, username: 'sHOP' }), row('3', { replies: [row('4', { fromId: '900' }), row('5', { fromId: null, username: null })] }),
    ] });
    h.state.mockRejectedValue(new Error('unknown field'));
    const page = await listModerationComments(actor, IG, '18');
    expect(page.comments.map((c) => c.own)).toEqual([true, true, false]);
    expect(page.comments[2].replies.map((c) => c.own)).toEqual([true, false]);
    expect(JSON.stringify(page)).not.toContain('fromId');
    expect(page.commentsEnabled).toBeNull();
    for (const log of logs) expect(log).not.toHaveBeenCalled();
  });

  it('asks whether comments are on only for the first page', async () => {
    h.list.mockResolvedValue({ next: null, comments: [] });
    h.state.mockResolvedValue(false);
    expect((await listModerationComments(actor, IG, '18')).commentsEnabled).toBe(false);
    await listModerationComments(actor, IG, '18', 'QVFIU');
    expect(h.state).toHaveBeenCalledOnce();
  });

  it('turns Meta failures into fixed codes', async () => {
    h.state.mockResolvedValue(null);
    for (const [error, code] of [
      [new MetaApiError('x', { httpStatus: 401 }), 'instagram_token_invalid'], [new MetaApiError('x', { httpStatus: 429 }), 'rate_limited'],
      [new InstagramGraphInputError(), 'invalid_request'], [new MetaApiError('x', { httpStatus: 500 }), 'meta_error'],
    ] as const) {
      h.list.mockRejectedValueOnce(error);
      await expect(listModerationComments(actor, IG, '18')).rejects.toMatchObject({ code });
    }
  });
});
