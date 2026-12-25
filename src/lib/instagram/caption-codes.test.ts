// v2.4-d: caption codes, with Meta and the database mocked. caption-codes.integration.test.ts covers the stored rows,
// tenancy and grants on a real database.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import type { CaptionMedia } from './graph';

const h = vi.hoisted(() => ({
  flows: [] as unknown[],
  bindings: [] as unknown[],
  accounts: [] as unknown[],
  sweep: [] as { account_id: string }[],
  dbCalls: 0,
  inserts: [] as unknown[][],
  jobs: [] as unknown[][],
  media: new Map<string, CaptionMedia[] | Error>(),
  graphCalls: [] as string[],
}));

const sqlOf = (s: TemplateStringsArray) => s.join('?');
vi.mock('@/lib/db/prisma', () => ({
  getWorkerPrisma: () => ({
    $queryRaw: async () => { h.dbCalls++; return h.sweep; },
    $executeRaw: async (_s: TemplateStringsArray, ...values: unknown[]) => { h.dbCalls++; h.jobs.push(values); return 1; },
  }),
}));
vi.mock('@/lib/db/tenant', () => ({
  withTenant: async (_c: unknown, work: (tx: unknown) => Promise<unknown>) => work({
    $queryRaw: async (s: TemplateStringsArray) => {
      h.dbCalls++;
      const sql = sqlOf(s);
      if (sql.includes('FROM flows f')) return h.flows;
      if (sql.includes('FROM instagram_caption_code_bindings')) return h.bindings;
      if (sql.includes('FROM instagram_accounts')) return h.accounts;
      return [];
    },
    $executeRaw: async (_s: TemplateStringsArray, ...values: unknown[]) => { h.dbCalls++; h.inserts.push(values); return 1; },
  }),
}));
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: (value: string) => `token-${value}` }));
vi.mock('./graph', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./graph')>()),
  listRecentCaptions: async (igUserId: string) => {
    h.graphCalls.push(igUserId);
    const answer = h.media.get(igUserId) ?? [];
    if (answer instanceof Error) throw answer;
    return answer;
  },
}));

import {
  captionHasCode, pickCodePost, resetCaptionCodeScheduleForTests, runCaptionCodePoll, scheduleCaptionCodePolls,
  waitingCaptionTriggers, bindingKey,
} from './caption-codes';

const A = '11111111-1111-4111-8111-111111111111';
const IG1 = '22222222-2222-4222-8222-222222222222', IG2 = '33333333-3333-4333-8333-333333333333';
const FLOW = '44444444-4444-4444-8444-444444444444', FLOW2 = '55555555-5555-4555-8555-555555555555';
const NOW = new Date('2026-12-19T10:00:00Z');
const AFTER = '2026-12-19T08:00:00.000Z';
const SECRET_CAPTION = 'Secret launch details #bx4k2p';
const codeTrigger = (code = 'bx4k2p', after = AFTER, extra: Record<string, unknown> = {}) =>
  ({ post_scope: 'caption_code', caption_code: code, code_after: after, ...extra });
const post = (id: string, timestamp: string | null, caption: string | null = SECRET_CAPTION): CaptionMedia =>
  ({ id, caption, timestamp, permalink: `https://www.instagram.com/p/${id}/` });

beforeEach(() => {
  vi.unstubAllEnvs();
  vi.stubEnv('INSTAGRAM_ENABLED', 'true');
  vi.stubEnv('IG_CAPTION_CODE_ENABLED', 'true');
  Object.assign(h, { flows: [], bindings: [], accounts: [], sweep: [], dbCalls: 0, inserts: [], jobs: [], graphCalls: [] });
  h.media = new Map();
  resetCaptionCodeScheduleForTests();
});
afterEach(() => vi.restoreAllMocks());

describe('captionHasCode', () => {
  it('finds the code as a whole tag anywhere in the caption', () => {
    for (const caption of ['#bx4k2p', 'New drop! #bx4k2p', '#bx4k2p is live', 'a #bx4k2p b', 'line one\n#bx4k2p', 'Sale!#bx4k2p', '(#bx4k2p)'])
      expect(captionHasCode(caption, 'bx4k2p'), caption).toBe(true);
  });
  it('ignores case and normalises full-width text', () => {
    expect(captionHasCode('Hello #BX4K2P', 'bx4k2p')).toBe(true);
    expect(captionHasCode('Hello ＃ｂｘ４ｋ２ｐ', 'bx4k2p')).toBe(true);
  });
  it('needs the #, a boundary on both sides, a caption and a valid code', () => {
    expect(captionHasCode('bx4k2p', 'bx4k2p')).toBe(false);
    expect(captionHasCode('#bx4k2pz', 'bx4k2p')).toBe(false);
    expect(captionHasCode('#bx4k2p_', 'bx4k2p')).toBe(false);
    expect(captionHasCode('a#bx4k2p', 'bx4k2p')).toBe(false);
    expect(captionHasCode(null, 'bx4k2p')).toBe(false);
    expect(captionHasCode('#bx4k2p.*', 'bx4k2p.*')).toBe(false);
    expect(captionHasCode('#anything', '.*')).toBe(false);
  });
});

describe('pickCodePost', () => {
  const after = new Date(AFTER);
  it('picks the oldest matching post at or after the code was chosen', () => {
    const media = [post('3', '2026-12-19T09:30:00Z'), post('2', '2026-12-19T09:00:00Z'), post('1', '2026-12-19T07:00:00Z'),
      post('4', '2026-12-19T08:30:00Z', 'no code here')];
    expect(pickCodePost(media, 'bx4k2p', after)?.id).toBe('2');
    expect(pickCodePost([post('5', AFTER)], 'bx4k2p', after)?.id).toBe('5');
  });
  it('returns null when nothing matches, and ignores posts without a time', () => {
    expect(pickCodePost([post('1', '2026-12-19T07:00:00Z')], 'bx4k2p', after)).toBeNull();
    expect(pickCodePost([post('1', null)], 'bx4k2p', after)).toBeNull();
    expect(pickCodePost([], 'bx4k2p', after)).toBeNull();
  });
  it('allows 10 minutes before the code was chosen, for a fast browser clock', () => {
    const at = (minutes: number) => new Date(after.getTime() + minutes * 60_000).toISOString();
    expect(pickCodePost([post('6', at(-9))], 'bx4k2p', after)?.id).toBe('6');
    expect(pickCodePost([post('7', at(-11))], 'bx4k2p', after)).toBeNull();
  });
});

describe('waitingCaptionTriggers', () => {
  const row = (trigger_config: unknown, extra_triggers: unknown = [], flow_id = FLOW, trigger_type = 'ig_comment') =>
    ({ flow_id, trigger_type, trigger_config, extra_triggers });
  it('finds primary and extra triggers with their effectiveTriggers index', () => {
    const rows = [row(codeTrigger(), [{ trigger_type: 'ig_comment', config: codeTrigger('bx9999', AFTER, { instagram_account_id: IG2 }) }])];
    expect(waitingCaptionTriggers(rows, new Set(), NOW)).toEqual([
      { flowId: FLOW, index: 0, code: 'bx4k2p', after: new Date(AFTER), instagramAccountId: null },
      { flowId: FLOW, index: 1, code: 'bx9999', after: new Date(AFTER), instagramAccountId: IG2 },
    ]);
  });
  it('skips bound, expired, invalid and other triggers', () => {
    const rows = [
      row(codeTrigger()),
      row(codeTrigger('bx2222', '2026-11-18T09:00:00Z'), [], FLOW2),
      row(codeTrigger('BAD', AFTER), [{ trigger_type: 'ig_comment', config: codeTrigger('bx3333', 'whenever') }], FLOW2),
      row({ post_scope: 'any' }, [{ trigger_type: 'keyword', config: codeTrigger('bx4444') }], FLOW2),
      row(codeTrigger('bx5555'), [], FLOW2, 'keyword'),
    ];
    expect(waitingCaptionTriggers(rows, new Set([bindingKey(FLOW, 'bx4k2p')]), NOW)).toEqual([]);
  });
});

describe('scheduleCaptionCodePolls', () => {
  it.each(['IG_CAPTION_CODE_ENABLED', 'INSTAGRAM_ENABLED'])('does nothing, with no query, while %s is off', async (name) => {
    vi.stubEnv(name, '');
    expect(await scheduleCaptionCodePolls(NOW.getTime(), true)).toBe(0);
    expect(h.dbCalls).toBe(0);
  });
  it('queues one job per listed workspace, deduped per 2-minute bucket, at most every 2 minutes', async () => {
    h.sweep = [{ account_id: A }];
    const now = NOW.getTime();
    expect(await scheduleCaptionCodePolls(now)).toBe(1);
    expect(h.jobs).toEqual([['instagram.caption_code_poll', A, `igcc:${A}:${Math.floor(now / 120_000)}`]]);
    expect(await scheduleCaptionCodePolls(now + 60_000)).toBe(0);
    expect(await scheduleCaptionCodePolls(now + 60_000, true)).toBe(1);
    expect(await scheduleCaptionCodePolls(now + 181_000)).toBe(1);
  });
});

describe('the job type', () => {
  it('routes instagram.caption_code_poll to the poll', async () => {
    const { handleInstagramJob, INSTAGRAM_CAPTION_CODE_POLL_JOB } = await import('./jobs');
    expect(INSTAGRAM_CAPTION_CODE_POLL_JOB).toBe('instagram.caption_code_poll');
    vi.stubEnv('IG_CAPTION_CODE_ENABLED', '');
    await expect(handleInstagramJob(A, INSTAGRAM_CAPTION_CODE_POLL_JOB, {})).resolves.toBeUndefined();
    expect(h.dbCalls).toBe(0);
  });
});

describe('runCaptionCodePoll', () => {
  const active = (id: string, ig: string) => ({ id, ig_user_id: ig, access_token_enc: 'enc', connection_kind: 'instagram_login' });
  beforeEach(() => {
    h.flows = [{ flow_id: FLOW, trigger_type: 'ig_comment', trigger_config: codeTrigger(), extra_triggers: [] }];
    h.accounts = [active(IG1, '901'), active(IG2, '902')];
  });

  it.each(['IG_CAPTION_CODE_ENABLED', 'INSTAGRAM_ENABLED'])('returns before any query or Graph call while %s is off', async (name) => {
    vi.stubEnv(name, '');
    expect(await runCaptionCodePoll(A, NOW)).toEqual({ bound: 0 });
    expect(await runCaptionCodePoll('not-a-uuid', NOW)).toEqual({ bound: 0 });
    expect(h.dbCalls).toBe(0);
    expect(h.graphCalls).toEqual([]);
  });

  it('binds the oldest matching post across accounts, and never logs a caption', async () => {
    const logs = [vi.spyOn(console, 'info'), vi.spyOn(console, 'log'), vi.spyOn(console, 'error'), vi.spyOn(console, 'warn')];
    h.media.set('901', [post('1001', '2026-12-19T09:30:00Z')]);
    h.media.set('902', [post('2001', '2026-12-19T09:00:00Z')]);
    expect(await runCaptionCodePoll(A, NOW)).toEqual({ bound: 1 });
    expect(h.inserts).toEqual([[A, FLOW, 0, 'bx4k2p', IG2, '2001', new Date('2026-12-19T09:00:00Z'), 'https://www.instagram.com/p/2001/']]);
    for (const spy of logs) for (const args of spy.mock.calls) expect(JSON.stringify(args)).not.toContain('Secret');
  });

  it('makes no Graph call when nothing waits', async () => {
    h.bindings = [{ flow_id: FLOW, trigger_index: 0, code: 'bx4k2p' }];
    expect(await runCaptionCodePoll(A, NOW)).toEqual({ bound: 0 });
    expect(h.graphCalls).toEqual([]);
  });

  it('reads only the trigger\'s own account when it names one', async () => {
    h.flows = [{ flow_id: FLOW, trigger_type: 'ig_comment', trigger_config: codeTrigger('bx4k2p', AFTER, { instagram_account_id: IG1 }), extra_triggers: [] }];
    h.media.set('901', [post('1001', '2026-12-19T09:30:00Z')]);
    expect(await runCaptionCodePoll(A, NOW)).toEqual({ bound: 1 });
    expect(h.graphCalls).toEqual(['901']);
  });

  it('skips an account Meta refuses, and binds nothing from it', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    h.media.set('901', new MetaApiError('refused', { code: 190, httpStatus: 400 }));
    h.media.set('902', []);
    expect(await runCaptionCodePoll(A, NOW)).toEqual({ bound: 0 });
    expect(h.inserts).toEqual([]);
  });

  it('rethrows a throttle or a server error so the job retries', async () => {
    h.media.set('901', new MetaApiError('busy', { code: 4, httpStatus: 400 }));
    await expect(runCaptionCodePoll(A, NOW)).rejects.toBeInstanceOf(MetaApiError);
    h.media.set('901', new MetaApiError('down', { code: 2, httpStatus: 503 }));
    await expect(runCaptionCodePoll(A, NOW)).rejects.toBeInstanceOf(MetaApiError);
    expect(h.inserts).toEqual([]);
  });
});
