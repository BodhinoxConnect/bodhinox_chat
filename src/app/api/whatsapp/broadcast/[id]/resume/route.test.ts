import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Every plan feature is on here; the plan gates themselves are covered by plan-feature-locks.integration.test.ts.
vi.mock('@/lib/billing/feature-gate', () => ({ requirePlanFeature: vi.fn(async () => {}), planIncludes: vi.fn(async () => true) }));
vi.mock('@/lib/billing/entitlements', async (original) => ({
  ...(await original<typeof import('@/lib/billing/entitlements')>()), requireFeature: vi.fn(async () => {}),
}));
const A = '11111111-1111-4111-8111-11111111111a';
const h = vi.hoisted(() => ({
  broadcast: null as Record<string, unknown> | null,
  numbers: [] as Record<string, unknown>[],
  enqueued: [] as unknown[][],
  permissionDenied: false,
  permissionChecks: [] as unknown[][],
  recipients: [] as Record<string, unknown>[],
  templates: [] as Record<string, unknown>[],
  unpaused: [] as unknown[][],
  steps: [] as string[],
  releases: [] as unknown[][],
  release: { outcome: { released: [], refused: [], held: [], holdReason: null }, templateStatus: null } as Record<string, unknown>,
}));

vi.mock('@/lib/auth/account', () => ({
  requireRole: async () => ({
    accountId: 'acct',
    userId: 'u-1',
    role: 'agent',
    db: {
      from(table: string) {
        const filters: Record<string, unknown> = {};
        const excluded: Record<string, unknown> = {};
        let update: Record<string, unknown> | null = null;
        const source = () => table === 'broadcasts' ? (h.broadcast ? [h.broadcast] : []) : table === 'whatsapp_config' ? h.numbers
          : table === 'broadcast_recipients' ? h.recipients : table === 'message_templates' ? h.templates : [];
        // The RETRYABLE_RECIPIENT_FILTER `.or()`: rows Meta refused for good (131049, 131026) are not counted.
        let finalExcluded = false;
        const rows = () => source().filter((r) => Object.entries(filters).every(([k, v]) =>
          k === 'account_id' || (Array.isArray(v) ? v.includes(r[k]) : v === null ? r[k] == null : r[k] === v))
          && Object.entries(excluded).every(([k, v]) => r[k] !== v)
          && !(finalExcluded && (r.error_code === 131049 || r.error_code === 131026)));
        const b: Record<string, unknown> = {
          select: () => b,
          update: (row: Record<string, unknown>) => { update = row; return b; },
          eq: (field: string, value: unknown) => { filters[field] = value; return b; },
          in: (field: string, value: unknown[]) => { filters[field] = value; return b; },
          is: (field: string, value: unknown) => { filters[field] = value; return b; },
          neq: (field: string, value: unknown) => { excluded[field] = value; return b; },
          or: (expr: string) => { finalExcluded = expr.includes('error_code.neq.131049'); return b; },
          single: async () => ({ data: rows()[0] ?? null, error: rows()[0] ? null : { message: 'none' } }),
          maybeSingle: async () => ({ data: rows()[0] ?? null, error: null }),
          then: (resolve: (r: { data: unknown[]; count: number; error: null }) => unknown) => {
            const matched = rows();
            if (update) for (const r of matched) Object.assign(r, update);
            return resolve({ data: matched, count: matched.length, error: null });
          },
        };
        return b;
      },
    },
  }),
  toErrorResponse: (e: { status?: number }) => new Response(null, { status: e?.status ?? 500 }),
}));
vi.mock('@/lib/auth/permissions', () => ({
  requirePermission: async (...args: unknown[]) => {
    h.permissionChecks.push(args);
    if (h.permissionDenied) throw Object.assign(new Error('This feature is turned off for your role'), { status: 403 });
  },
}));
vi.mock('@/lib/jobs/queue', () => ({ enqueueJob: async (...args: unknown[]) => { h.enqueued.push(args); h.steps.push('enqueue'); return 'job-1'; } }));
// The A/B version check reads the database (ab-test.integration.test.ts); here only its answer matters.
const ab = vi.hoisted(() => ({ unavailable: false, lost: null as string | null }));
vi.mock('@/lib/broadcasts/ab-variants', async (original) => ({ ...(await original<typeof import('@/lib/broadcasts/ab-variants')>()), versionTemplateUnavailable: async () => ab.unavailable, lostVersionUnavailable: async () => ab.lost }));
// The products check itself runs through this route in product-campaigns.integration.test.ts.
const products = vi.hoisted(() => ({ problem: null as string | null }));
vi.mock('@/lib/broadcasts/campaign-products', () => ({ campaignProductsProblem: async () => products.problem }));
vi.mock('@/lib/broadcasts/several-numbers', () => ({ numbersInUse: async () => null, numbersToRetry: async () => null, notOnFilter: () => null }));
// The member's channel access runs on PostgreSQL in lib/broadcasts/number-access.integration.test.ts.
vi.mock('@/lib/broadcasts/number-access', () => ({ assertStoredCampaignNumbers: async () => {}, limitedCampaignNumbers: async () => null }));
vi.mock('@/lib/db/tenant', () => ({ withTenant: async (_scope: unknown, fn: (tx: unknown) => unknown) => fn({ $queryRaw: async () => [] }) }));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({}) }));
vi.mock('@/lib/broadcasts/pause', () => ({
  unpauseBroadcast: async (...args: unknown[]) => { h.unpaused.push(args); h.steps.push('unpause'); return true; },
  campaignHeaderMedia: async () => null,
}));

// ie-a: the check itself runs on PostgreSQL in broadcast-core.send-guard.integration.test.ts.
const quiet = vi.hoisted(() => ({ waits: vi.fn(async () => false) }));
vi.mock('@/lib/send-guard/campaign', () => ({ campaignWaitsForQuietHours: quiet.waits }));
vi.mock('@/lib/broadcasts/awaiting-template', () => ({
  releaseAwaitingCampaignNow: async (...args: unknown[]) => { h.releases.push(args); return h.release; },
}));

const cap = vi.hoisted(() => ({ hit: null as string | null, checks: [] as unknown[][] }));
vi.mock('@/lib/broadcasts/cost-cap', () => ({ costCapStillReached: async (...args: unknown[]) => { cap.checks.push(args); return cap.hit; } }));

import { POST } from './route';
import { UNCERTAIN_SEND_MESSAGE } from '@/lib/whatsapp/broadcast-core';
import { RESUME_MAX_PER_REQUEST } from '@/lib/whatsapp/broadcast-resume';

const resume = (scope = 'pending') => POST(
  new Request('http://localhost/api/whatsapp/broadcast/b-1/resume', { method: 'POST', body: JSON.stringify({ scope }) }),
  { params: Promise.resolve({ id: 'b-1' }) },
);
const past = new Date(Date.now() - 60_000).toISOString();
const future = new Date(Date.now() + 3_600_000).toISOString();
const connected = { id: A, phone_number_id: '1000', access_token: 'enc', status: 'connected', is_default: true };
const disconnected = { ...connected, access_token: '', status: 'disconnected', is_default: false };

describe('POST /api/whatsapp/broadcast/[id]/resume for a held campaign', () => {
  beforeEach(() => { h.enqueued = []; h.numbers = [connected]; h.permissionDenied = false; h.permissionChecks = []; h.recipients = []; h.templates = []; });

  it('requires campaigns.send for the caller and queues nothing when it is turned off', async () => {
    h.broadcast = { id: 'b-1', status: 'sending', scheduled_at: null, whatsapp_config_id: A };
    h.permissionDenied = true;
    expect((await resume()).status).toBe(403);
    expect(h.permissionChecks).toEqual([[{ accountId: 'acct', userId: 'u-1', role: 'agent' }, 'campaigns.send']]);
    expect(h.enqueued).toEqual([]);
  });

  it('refuses a draft campaign: drafts are started by create/schedule, never resume', async () => {
    h.broadcast = { id: 'b-1', status: 'draft', scheduled_at: null, whatsapp_config_id: A };
    for (const scope of ['pending', 'failed', 'all']) expect((await resume(scope)).status).toBe(409);
    expect(h.enqueued).toEqual([]);
  });

  it('says when everybody it would send to is in quiet hours, and still queues the pass', async () => {
    h.broadcast = { id: 'b-1', status: 'sent', scheduled_at: null, whatsapp_config_id: A, template_name: 'promo', template_language: 'en' };
    h.recipients = [{ id: 'r-1', broadcast_id: 'b-1', status: 'failed', outcome_uncertain_at: null, error_code: null }];
    expect(await (await resume('failed')).json()).not.toHaveProperty('waits_for_quiet_hours');
    quiet.waits.mockResolvedValueOnce(true);
    expect(await (await resume('failed')).json()).toMatchObject({ resuming: 1, waits_for_quiet_hours: true });
    // The check is only a wording: when it fails, the retry still goes.
    quiet.waits.mockRejectedValueOnce(new Error('lookup failed'));
    expect(await (await resume('failed')).json()).not.toHaveProperty('waits_for_quiet_hours');
    expect(h.enqueued).toHaveLength(3);
  });

  it('refuses while its number is still disconnected, with the clear message and nothing queued', async () => {
    h.broadcast = { id: 'b-1', status: 'sending', scheduled_at: null, whatsapp_config_id: A };
    h.numbers = [disconnected];
    const res = await resume();
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.code).toBe('whatsapp_number_disconnected');
    expect(body.error).toMatch(/disconnected/i);
    expect(h.enqueued).toEqual([]);
  });

  it('refuses a past-due scheduled campaign while its number is disconnected', async () => {
    h.broadcast = { id: 'b-1', status: 'scheduled', scheduled_at: past, whatsapp_config_id: A };
    h.numbers = [disconnected];
    expect((await resume()).status).toBe(409);
    expect(h.enqueued).toEqual([]);
  });

  it('resumes a held sending campaign once its number is connected again', async () => {
    h.broadcast = { id: 'b-1', status: 'sending', scheduled_at: null, whatsapp_config_id: A };
    const res = await resume();
    expect(res.status).toBe(202);
    expect(h.enqueued[0][0]).toBe('broadcast.dispatch');
    expect(h.enqueued[0][2]).toMatchObject({ tenantId: 'acct', requeueCompleted: true, dedupeKey: 'broadcast:b-1:initial' });
  });

  it('resumes a held past-due scheduled campaign once its number is connected again', async () => {
    h.broadcast = { id: 'b-1', status: 'scheduled', scheduled_at: past, whatsapp_config_id: A };
    expect((await resume()).status).toBe(202);
    expect(h.enqueued).toHaveLength(1);
  });

  it('still refuses a campaign scheduled for later, and a cancelled one', async () => {
    h.broadcast = { id: 'b-1', status: 'scheduled', scheduled_at: future, whatsapp_config_id: A };
    expect((await resume()).status).toBe(409);
    h.broadcast = { id: 'b-1', status: 'cancelled', scheduled_at: null, whatsapp_config_id: A };
    expect((await resume()).status).toBe(409);
    expect(h.enqueued).toEqual([]);
  });

  it('never resumes on another number: a legacy campaign with no number and none connected is refused', async () => {
    h.broadcast = { id: 'b-1', status: 'sending', scheduled_at: null, whatsapp_config_id: null };
    h.numbers = [disconnected];
    const res = await resume();
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe('whatsapp_not_configured');
    expect(h.enqueued).toEqual([]);
  });
});

describe('POST /api/whatsapp/broadcast/[id]/resume confirmation count (audit findings 11, 12, 15)', () => {
  beforeEach(() => {
    h.enqueued = []; h.numbers = [connected]; h.permissionDenied = false; h.permissionChecks = [];
    h.templates = [];
    h.broadcast = { id: 'b-1', status: 'sent', scheduled_at: null, whatsapp_config_id: A };
  });
  const row = (status: string, extra: Record<string, unknown> = {}) =>
    ({ broadcast_id: 'b-1', status, outcome_uncertain_at: null, error_message: status === 'failed' ? 'boom' : null, ...extra });

  it('answers with the real number of recipients a Resume covers', async () => {
    h.broadcast = { id: 'b-1', status: 'sending', scheduled_at: null, whatsapp_config_id: A };
    h.recipients = [row('pending'), row('pending'), row('pending'), row('failed'), row('sent')];
    const body = await (await resume('pending')).json();
    expect(body).toMatchObject({ resuming: 3, remaining: 0 });
  });

  it('counts failed rows for Retry failed, leaving out uncertain sends, including legacy ones by their text', async () => {
    const legacy = row('failed', { error_message: UNCERTAIN_SEND_MESSAGE });
    h.recipients = [row('failed'), row('failed'), row('failed', { outcome_uncertain_at: '2026-11-10T00:00:00Z' }), legacy, row('pending')];
    const res = await resume('failed');
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({ resuming: 2, remaining: 0 });
    // The legacy row now carries the flag, so the worker leaves it out too.
    expect(legacy.outcome_uncertain_at).toEqual(expect.any(String));
  });

  it('gives each Retry failed its own retry id, so the worker sends rows Meta failed after accepting them again', async () => {
    h.recipients = [row('failed', { whatsapp_message_id: 'wamid.1' })];
    await resume('failed');
    await resume('failed');
    const [first, second] = h.enqueued.map((call) => call[1] as { retryId?: string });
    expect(first.retryId).toMatch(/^[0-9a-f-]{36}$/);
    expect(second.retryId).not.toBe(first.retryId);
    expect(h.enqueued[0][2]).toMatchObject({ dedupeKey: `broadcast:b-1:retry:${first.retryId}` });
  });

  it('caps a retry at one pass and reports the rest', async () => {
    h.recipients = Array.from({ length: RESUME_MAX_PER_REQUEST + 5 }, () => row('failed'));
    expect(await (await resume('failed')).json()).toMatchObject({ resuming: RESUME_MAX_PER_REQUEST, remaining: 5 });
  });

  it('answers 0 when nothing is in scope', async () => {
    h.recipients = [row('sent')];
    expect(await (await resume('failed')).json()).toMatchObject({ resuming: 0, remaining: 0 });
  });

  it("leaves Meta's final refusals for a person (131049, 131026) out of Retry failed", async () => {
    h.recipients = [row('failed'), row('failed', { error_code: 131049 }), row('failed', { error_code: 131026 }), row('failed', { error_code: 131048 })];
    expect(await (await resume('failed')).json()).toMatchObject({ resuming: 2, remaining: 0 });
  });

  it.each(['products_unavailable', 'products_missing'])('refuses to resume with %s, and queues nothing', async (problem) => {
    products.problem = problem;
    try {
      h.recipients = [row('pending')];
      const res = await resume('pending');
      expect([res.status, (await res.json()).code]).toEqual([409, problem]);
      expect(h.enqueued).toEqual([]);
    } finally { products.problem = null; }
  });

  it('refuses to resume while Meta has the template paused, disabled or rejected, and queues nothing', async () => {
    h.broadcast = { ...(h.broadcast ?? {}), template_name: 'promo', template_language: 'en_US' };
    for (const status of ['PAUSED', 'DISABLED', 'REJECTED']) {
      h.templates = [{ id: 't-1', user_id: 'u-1', account_id: 'acct', name: 'promo', language: 'en_US', body_text: 'Hi', status }];
      h.recipients = [row('failed')];
      const res = await resume('failed');
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: 'template_unavailable' });
    }
    // An A/B campaign is refused for its version B too.
    h.templates[0].status = 'APPROVED';
    ab.unavailable = true;
    expect((await resume('failed')).status).toBe(409);
    expect(h.enqueued).toEqual([]);
    ab.unavailable = false;
    expect((await resume('failed')).status).toBe(202);
  });

  it('leaves out the failed people of a lost A/B version whose template is paused, and says so when nobody else is left', async () => {
    h.broadcast = { id: 'b-1', status: 'sending', scheduled_at: null, whatsapp_config_id: A };
    h.enqueued = [];
    const failed = (variant_id: string) => ({ broadcast_id: 'b-1', status: 'failed', outcome_uncertain_at: null, variant_id });
    h.recipients = [failed('lost'), failed('lost'), failed('won')];
    ab.lost = 'lost';
    try {
      expect(await (await resume('failed')).json()).toMatchObject({ resuming: 1, remaining: 0 });
      h.enqueued = [];
      h.recipients = [failed('lost')];
      const refused = await resume('failed');
      expect([refused.status, (await refused.json()).code]).toEqual([409, 'template_unavailable']);
      expect(h.enqueued).toEqual([]);
    } finally { ab.lost = null; }
  });
});

describe('POST /api/whatsapp/broadcast/[id]/resume for paused and Instagram campaigns', () => {
  beforeEach(() => {
    h.enqueued = []; h.numbers = [connected]; h.permissionDenied = false; h.permissionChecks = []; h.unpaused = []; h.steps = [];
    h.recipients = [{ broadcast_id: 'b-1', status: 'pending', outcome_uncertain_at: null }];
  });

  it('puts a paused campaign back to sending before queueing its pass, in the caller tenant', async () => {
    h.broadcast = { id: 'b-1', status: 'paused', scheduled_at: null, whatsapp_config_id: A };
    expect((await resume()).status).toBe(202);
    expect(h.unpaused).toEqual([[{ accountId: 'acct', userId: 'u-1', role: 'agent' }, 'b-1', false]]);
    expect(h.steps).toEqual(['unpause', 'enqueue']);
  });

  it('refuses a failed or all retry on a paused campaign without unpausing or queueing anything', async () => {
    h.broadcast = { id: 'b-1', status: 'paused', scheduled_at: null, whatsapp_config_id: A };
    for (const scope of ['failed', 'all']) {
      const res = await POST(new Request('http://localhost/api/whatsapp/broadcast/b-1/resume', {
        method: 'POST', body: JSON.stringify({ scope }),
      }), { params: Promise.resolve({ id: 'b-1' }) });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: 'resume_paused_first' });
    }
    expect(h.unpaused).toEqual([]);
    expect(h.enqueued).toEqual([]);
  });

  it('never unpauses when campaigns.send is turned off', async () => {
    h.broadcast = { id: 'b-1', status: 'paused', scheduled_at: null, whatsapp_config_id: A };
    h.permissionDenied = true;
    expect((await resume()).status).toBe(403);
    expect(h.unpaused).toEqual([]);
    expect(h.enqueued).toEqual([]);
  });

  it('does not need a WhatsApp number for an Instagram campaign and never forwards header media', async () => {
    h.broadcast = { id: 'b-1', status: 'sending', scheduled_at: null, whatsapp_config_id: null, channel: 'instagram' };
    h.numbers = [disconnected];
    const res = await POST(new Request('http://localhost/api/whatsapp/broadcast/b-1/resume', {
      method: 'POST', body: JSON.stringify({ scope: 'pending', headerMediaUrl: 'https://example.com/a.png' }),
    }), { params: Promise.resolve({ id: 'b-1' }) });
    expect(res.status).toBe(202);
    expect(h.enqueued[0][1]).toEqual({ broadcastId: 'b-1', scope: 'pending' });
  });
});

// Not behind TEMPLATE_APPROVAL_AUTOSEND_ENABLED: it is unset in this file, and the guards still hold.
describe('POST resume for a campaign set up on a template in review', () => {
  const one = [{ id: 'b-1', name: 'C', userId: 'u-1' }];
  const result = (templateStatus: string | null, outcome: Record<string, unknown> = {}) =>
    ({ templateStatus, outcome: { released: [], refused: [], held: [], holdReason: null, ...outcome } });
  beforeEach(() => {
    h.enqueued = []; h.unpaused = []; h.releases = []; h.numbers = [connected]; h.permissionDenied = false; h.templates = [];
    h.recipients = [{ id: 'r-1', broadcast_id: 'b-1', status: 'pending', outcome_uncertain_at: null }, { id: 'r-2', broadcast_id: 'b-1', status: 'pending', outcome_uncertain_at: null }];
    h.broadcast = { id: 'b-1', status: 'paused', pause_reason: 'awaiting_template', scheduled_at: null, whatsapp_config_id: A };
  });
  afterEach(() => {
    // Whatever the answer, the generic resume path is never reached.
    expect(h.unpaused).toEqual([]);
    expect(h.enqueued).toEqual([]);
  });

  it.each([
    ['template_pending', result('PENDING')],
    ['template_missing', result(null)],
    ['template_changed', result('APPROVED', { refused: one })],
    ['campaign_held', result('APPROVED', { held: one, holdReason: 'number' })],
    ['conflict', result('APPROVED')],
  ])('answers 409 %s', async (code, release) => {
    h.release = release;
    const res = await resume();
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code });
    expect(h.releases).toEqual([[{ accountId: 'acct', userId: 'u-1', role: 'agent' }, 'b-1']]);
  });

  it('promises an automatic start only with the approval switch on', async () => {
    h.release = result('PENDING');
    expect((await (await resume()).json()).error).toContain('Press Resume again once it is approved');
    vi.stubEnv('TEMPLATE_APPROVAL_AUTOSEND_ENABLED', 'true');
    expect((await (await resume()).json()).error).toContain('sends by itself once it is approved');
    vi.unstubAllEnvs();
  });

  it('answers 202 with the waiting recipients once the release started it', async () => {
    h.release = result('APPROVED', { released: one });
    const res = await resume();
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({ success: true, queued: true, resuming: 2, remaining: 0 });
  });

  it('never starts a campaign whose template Meta changed', async () => {
    h.broadcast = { ...h.broadcast, pause_reason: 'template_changed' };
    const res = await resume();
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'template_changed' });
    expect(h.releases).toEqual([]);
  });

  it('keeps the permission check and answers an unknown campaign with 404', async () => {
    h.permissionDenied = true;
    expect((await resume()).status).toBe(403);
    h.permissionDenied = false;
    h.broadcast = null;
    expect((await resume()).status).toBe(404);
    expect(h.releases).toEqual([]);
  });
});

describe('POST /api/whatsapp/broadcast/[id]/resume for a campaign paused by a cost cap (ie-e)', () => {
  beforeEach(() => {
    Object.assign(h, { enqueued: [], numbers: [connected], permissionDenied: false, permissionChecks: [], templates: [], unpaused: [], steps: [],
      recipients: [{ id: 'r-1', broadcast_id: 'b-1', status: 'pending', outcome_uncertain_at: null }],
      broadcast: { id: 'b-1', status: 'paused', pause_reason: 'cost_cap', scheduled_at: null, whatsapp_config_id: A } });
    Object.assign(cap, { hit: null, checks: [] });
    vi.stubEnv('CAMPAIGN_COST_CAP_ENABLED', 'true');
  });
  afterEach(() => vi.unstubAllEnvs());

  it.each(['campaign', 'month', 'unpriced'])('answers 409 while the cap has no room (%s) and starts nothing', async (hit) => {
    cap.hit = hit;
    const res = await resume();
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'cost_cap', hit, error: expect.any(String) });
    expect(cap.checks).toEqual([[{ accountId: 'acct', userId: 'u-1', role: 'agent' }, 'b-1']]);
    expect(h.unpaused).toEqual([]);
    expect(h.enqueued).toEqual([]);
  });

  it('resumes as before once there is room', async () => {
    expect((await resume()).status).toBe(202);
    expect(h.steps).toEqual(['unpause', 'enqueue']);
  });

  it('refuses at the cap before it looks at quiet hours, and says that the messages wait once there is room', async () => {
    h.broadcast = { ...h.broadcast, template_name: 'promo', template_language: 'en' };
    quiet.waits.mockClear();
    quiet.waits.mockResolvedValueOnce(true);
    cap.hit = 'campaign';
    const refused = await (await resume()).json();
    expect(refused).toMatchObject({ code: 'cost_cap', hit: 'campaign' });
    expect(refused).not.toHaveProperty('waits_for_quiet_hours');
    expect(quiet.waits).not.toHaveBeenCalled();
    cap.hit = null;
    const res = await resume();
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({ resuming: 1, waits_for_quiet_hours: true });
    expect(h.steps).toEqual(['unpause', 'enqueue']);
  });

  it('checks no cap for another pause reason, or with the switch off', async () => {
    cap.hit = 'campaign';
    h.broadcast = { ...h.broadcast, pause_reason: null };
    expect((await resume()).status).toBe(202);
    h.broadcast = { ...h.broadcast, pause_reason: 'cost_cap' };
    vi.stubEnv('CAMPAIGN_COST_CAP_ENABLED', '');
    expect((await resume()).status).toBe(202);
    expect(cap.checks).toEqual([]);
  });
});
