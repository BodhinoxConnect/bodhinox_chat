import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  planError: null as unknown,
  claimed: 0,
  delivered: 0,
  finalized: 0,
  settleError: null as unknown,
  onlySending: undefined as undefined | boolean,
  unlocked: 0,
  enqueued: [] as unknown[],
  steps: [] as string[],
  throttled: false,
  stopped: false,
  channel: 'whatsapp' as 'whatsapp' | 'instagram',
  igPass: { sent: 1, failed: 0, remaining: 0, stopped: false, held: [] } as Record<string, unknown>,
  igCalls: [] as unknown[][],
  igWaits: 0,
  timedOut: false,
  deliverOptions: null as null | Record<string, unknown>,
  windowWaits: [] as unknown[][],
  outsideWindow: false,
  halted: null as null | string,
  haltedTemplate: undefined as undefined | { name: string; language: string },
  halts: [] as unknown[][],
  paced: [] as unknown[][],
  claimers: [] as unknown[][],
  mediaKind: null as null | string,
  mediaPhase: { done: true, worked: false } as { done: boolean; worked: boolean; stopped?: boolean; waiting?: boolean },
  mediaCalls: [] as unknown[][],
  linksLeft: undefined as undefined | string[],
  planOnly: [] as unknown[],
  remaining: 0,
  claimOk: true,
  deletedTemplate: null as null | { left: boolean },
  deletedCalls: [] as unknown[][],
}));

vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({}) }));
vi.mock('@/lib/data/admin', () => ({ createAdminClient: () => ({}) }));
vi.mock('./scope', () => ({ withJobScope: (_scope: unknown, fn: () => unknown) => fn() }));
vi.mock('./queue', () => ({ enqueueJob: async (...args: unknown[]) => { h.enqueued.push(args); return 'job-2'; } }));
vi.mock('@/lib/whatsapp/process-webhook', () => ({ processWebhook: vi.fn(), processInboundActions: vi.fn() }));
vi.mock('@/lib/automations/engine', () => ({ expireAwaitingReplies: vi.fn(), resumePendingExecution: vi.fn() }));
vi.mock('./scheduled-audience', () => ({ executeScheduledOccurrence: vi.fn(), queueScheduledOccurrence: vi.fn(), recordSkippedOccurrence: vi.fn(), ScheduledAudienceError: class extends Error {} }));
vi.mock('@/lib/flows/fallback', () => ({ resolveFallbackPolicy: vi.fn() }));
vi.mock('@/lib/flows/engine', () => ({ handleFlowTimer: vi.fn(), staleSince: vi.fn() }));
vi.mock('@/lib/webhooks/deliver', () => ({ deliverQueuedWebhook: vi.fn() }));
vi.mock('@/lib/whatsapp/health-sync', () => ({ HEALTH_SYNC_JOB: 'whatsapp.health_sync', scheduleHealthSync: vi.fn(), syncNumberHealth: vi.fn() }));
vi.mock('@/lib/whatsapp/number-admin', () => ({ NUMBER_DISCONNECTED_REASON: 'whatsapp_number_disconnected' }));
vi.mock('@/lib/broadcasts/schedule', () => ({
  broadcastDispatchable: async () => true,
  lockBroadcastDelivery: async () => '2026-12-27 10:00:00.123456+00',
  unlockBroadcastDelivery: async () => { h.unlocked += 1; },
  claimBroadcastStart: async () => { h.claimed += 1; return h.claimOk; },
  failDeletedTemplatePeople: async (...args: unknown[]) => { h.deletedCalls.push(args); return h.deletedTemplate; },
  prepareFailedRetry: async (_account: string, _broadcast: string, retryId: string) => { h.steps.push(`prepare:${retryId}`); return 1; },
}));
vi.mock('@/lib/broadcasts/pause', () => ({ broadcastHalted: async () => false }));
vi.mock('@/lib/db/tenant', () => ({ withTenant: async (_scope: unknown, fn: (tx: unknown) => unknown) => fn({ tx: true, $queryRaw: async () => [], $executeRaw: async () => 0 }) }));
vi.mock('@/lib/whatsapp/send-refusals', () => ({ haltCampaigns: async (...args: unknown[]) => { h.halts.push(args); return []; } }));
vi.mock('@/lib/whatsapp/send-pacing', () => ({ paceBulkSend: async (...args: unknown[]) => { h.paced.push(args); } }));
const claim = async () => 1;
vi.mock('@/lib/broadcasts/cost-cap', () => ({ makeCostClaimer: async (...args: unknown[]) => { h.claimers.push(args); return claim; } }));
vi.mock('@/lib/broadcasts/person-media', () => ({
  LINK_RECHECK_DELAY_MS: 60_000,
  checkCampaignMediaLinks: async (...args: unknown[]) => { h.steps.push('links'); h.mediaCalls.push(args); return h.mediaPhase; },
}));
vi.mock('@/lib/broadcasts/send-window', () => ({
  requeueForSendWindow: async (...args: unknown[]) => { h.windowWaits.push(args); return h.outsideWindow; },
}));
// A campaign without a time per person (backlog 92; local-time.integration.test.ts has the others).
vi.mock('@/lib/broadcasts/local-time', () => ({ timedCampaign: async () => null, tryAgainLater: async () => {} }));
vi.mock('@/lib/broadcasts/several-numbers', async (original) => ({ ...(await original<object>()), waitsWithoutPass: async () => false }));
// One number (backlog 74; several-numbers.integration.test.ts has the others).
vi.mock('@/lib/broadcasts/daily-limit', async (original) => ({ ...(await original<object>()), numbersOfPass: async () => null }));
vi.mock('@/lib/broadcasts/instagram', () => ({
  broadcastChannel: async () => h.channel,
  deliverInstagramBroadcast: async (...args: unknown[]) => { h.igCalls.push(args); return h.igPass; },
  showInstagramWait: async () => { h.igWaits += 1; },
}));
vi.mock('@/lib/whatsapp/broadcast-resume', () => ({
  planBroadcastResume: async (...args: unknown[]) => {
    h.planOnly.push(args[4]);
    h.steps.push('plan');
    if (h.planError) throw h.planError;
    return { plan: { phoneNumberId: 'pn-1', templateName: 'promo', templateLanguage: 'en_US', ...(h.mediaKind ? { personMediaKind: h.mediaKind } : {}) }, remaining: h.remaining };
  },
}));
vi.mock('@/lib/whatsapp/broadcast-core', () => {
  class BroadcastError extends Error {
    constructor(readonly code: string, message: string, readonly status: number) { super(message); }
  }
  return {
    BroadcastError,
    MAX_THROTTLE_RETRIES: 6,
    throttleDelayMs: () => 1000,
    deliverBroadcast: async (_db: unknown, _plan: unknown, options: Record<string, unknown>) => {
      h.delivered += 1;
      h.deliverOptions = options;
      if (h.halted) return { sent: 1, throttled: false, halted: h.halted, haltedTemplate: h.haltedTemplate };
      if (h.timedOut) return { sent: 3, throttled: false, timedOut: true };
      if (h.stopped) return { sent: 0, throttled: false, stopped: true };
      return h.throttled ? { sent: 0, throttled: true } : { sent: 1, throttled: false, ...(h.linksLeft ? { linksLeft: h.linksLeft } : {}) };
    },
    finalizeBroadcastStatus: async (_db: unknown, _id: string, onlySending?: boolean) => { h.finalized += 1; h.onlySending = onlySending; if (h.settleError) throw h.settleError; },
  };
});

import { handleJob } from './handlers';
import { BroadcastError } from '@/lib/whatsapp/broadcast-core';
import type { Job } from './queue';

const ACCOUNT = '11111111-1111-4111-8111-11111111111a';
const BROADCAST = '22222222-2222-4222-8222-22222222222b';
/** Every describe resets every field, so no test inherits another block's state. */
function reset() {
  Object.assign(h, {
    planError: null, settleError: null, claimed: 0, delivered: 0, finalized: 0, unlocked: 0, enqueued: [], steps: [], throttled: false, stopped: false,
    channel: 'whatsapp', igPass: { sent: 1, failed: 0, remaining: 0, stopped: false, held: [] }, igCalls: [], igWaits: 0, timedOut: false, deliverOptions: null,
    windowWaits: [], outsideWindow: false, halted: null, haltedTemplate: undefined, halts: [], paced: [], claimers: [],
    mediaKind: null, mediaPhase: { done: true, worked: false }, mediaCalls: [], linksLeft: undefined, planOnly: [],
    remaining: 0, claimOk: true, deletedTemplate: null, deletedCalls: [],
  });
}
const job = { id: 'job-1', type: 'broadcast.dispatch', tenant_id: ACCOUNT, payload: { broadcastId: BROADCAST, scope: 'pending' } } as unknown as Job;

describe('broadcast.dispatch on a disconnected number', () => {
  beforeEach(reset);

  it('holds the campaign: completes without retry, status untouched, one reason logged', async () => {
    h.planError = new BroadcastError('whatsapp_number_disconnected', 'This WhatsApp number was disconnected.', 409);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // Resolves (no throw), so the queue neither retries nor burns an attempt.
    await expect(handleJob(job)).resolves.toBeUndefined();
    expect(h.claimed).toBe(0); // never moved to 'sending'
    expect(h.delivered).toBe(0);
    expect(h.finalized).toBe(0); // status left as it was
    expect(h.enqueued).toEqual([]); // no follow-up pass, no other number
    expect(h.unlocked).toBe(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][1]).toEqual({ broadcastId: BROADCAST, reason: 'whatsapp_number_disconnected' });
    warn.mockRestore();
  });

  it('still throws (and so retries) other broadcast errors', async () => {
    h.planError = new BroadcastError('internal', 'Failed to load recipients', 500);
    await expect(handleJob(job)).rejects.toMatchObject({ code: 'internal' });
    expect(h.unlocked).toBe(1);
  });

  it('sends normally once the number is connected', async () => {
    await handleJob(job);
    expect(h.claimed).toBe(1);
    expect(h.delivered).toBe(1);
  });
});

describe('broadcast.dispatch for one "Retry failed" request (audit finding 11)', () => {
  const RETRY = '33333333-3333-4333-8333-33333333333c';
  const retryJob = { ...job, payload: { broadcastId: BROADCAST, scope: 'failed', retryId: RETRY } } as unknown as Job;
  beforeEach(reset);

  it('applies the retry generation before planning the pass', async () => {
    await handleJob(retryJob);
    expect(h.steps).toEqual([`prepare:${RETRY}`, 'plan']);
    expect(h.delivered).toBe(1);
  });

  it('never applies a retry generation to a Resume of pending recipients', async () => {
    await handleJob({ ...job, payload: { broadcastId: BROADCAST, scope: 'pending', retryId: RETRY } } as unknown as Job);
    expect(h.steps).toEqual(['plan']);
  });

  it('a throttled follow-up pass does not apply the same request again', async () => {
    h.throttled = true;
    await handleJob(retryJob);
    expect(h.enqueued).toHaveLength(1);
    const [, payload] = h.enqueued[0] as [string, Record<string, unknown>];
    expect(payload).toMatchObject({ broadcastId: BROADCAST, scope: 'failed', throttles: 1 });
    expect(payload).not.toHaveProperty('retryId');
  });
});

describe('broadcast.dispatch pause and Instagram campaigns', () => {
  beforeEach(reset);

  it('a paused WhatsApp pass queues no follow-up and leaves the status alone', async () => {
    h.stopped = true;
    await handleJob(job);
    expect(h.delivered).toBe(1);
    expect(h.enqueued).toEqual([]);
    expect(h.finalized).toBe(0);
    expect(h.unlocked).toBe(1);
  });

  it('an Instagram "Retry failed" keeps to the accounts of the member who asked; no other pass does', async () => {
    h.channel = 'instagram';
    for (const scope of ['failed', 'pending']) await handleJob({ ...job, payload: { ...job.payload, scope, allowedAccounts: ['x'] } });
    await handleJob({ ...job, payload: { ...job.payload, scope: 'failed' } });
    expect(h.igCalls.map((call) => (call[3] as Record<string, unknown>).allowedAccounts)).toEqual([['x'], undefined, undefined]);
  });

  it('an Instagram campaign never plans a WhatsApp template pass', async () => {
    h.channel = 'instagram';
    await handleJob(job);
    expect(h.steps).toEqual([]);
    expect(h.delivered).toBe(0);
    expect(h.igCalls).toHaveLength(1);
    expect(h.igCalls[0].slice(0, 3)).toEqual([ACCOUNT, BROADCAST, 'pending']);
    expect(h.claimed).toBe(1);
    expect(h.finalized).toBe(1);
    expect(h.unlocked).toBe(1);
  });

  it('an Instagram backlog queues the next pass; a paused one does not settle', async () => {
    h.channel = 'instagram';
    h.igPass = { sent: 1000, failed: 0, remaining: 5, stopped: false };
    await handleJob(job);
    expect(h.enqueued).toHaveLength(1);
    const [type, payload] = h.enqueued[0] as [string, Record<string, unknown>];
    expect(type).toBe('broadcast.dispatch');
    expect(payload).toEqual({ broadcastId: BROADCAST, scope: 'pending' });
    h.enqueued = []; h.finalized = 0;
    expect(h.igWaits).toBe(0);
    h.igPass = { sent: 3, failed: 0, remaining: 7, stopped: true };
    await handleJob(job);
    expect(h.enqueued).toEqual([]);
    expect(h.finalized).toBe(0);
  });

  it('a limited Instagram account: one wake-up at its time, for a retry with its own people, and the campaign shows it', async () => {
    h.channel = 'instagram';
    const heldUntil = new Date(Date.now() + 600_000), person = '44444444-4444-4444-8444-44444444444d';
    h.igPass = { sent: 1, failed: 0, remaining: 1, stopped: false, held: [person], heldUntil };
    await handleJob(job);
    await handleJob({ ...job, payload: { broadcastId: BROADCAST, scope: 'failed', retryId: '33333333-3333-4333-8333-33333333333c', allowedAccounts: ['x'] } });
    expect(h.enqueued.map((call) => (call as unknown[])[1])).toEqual([
      { broadcastId: BROADCAST, scope: 'pending', throttles: 0 },
      { broadcastId: BROADCAST, scope: 'failed', throttles: 0, allowedAccounts: ['x'], recipientIds: [person] },
    ]);
    expect(h.enqueued.map((call) => ((call as unknown[])[2] as { runAt: Date }).runAt)).toEqual([heldUntil, heldUntil]);
    expect(h.igWaits).toBe(2);
    // The wake-up itself tries only them.
    await handleJob({ ...job, payload: { broadcastId: BROADCAST, scope: 'failed', recipientIds: [person] } });
    expect(h.igCalls.map((call) => (call[3] as Record<string, unknown>).only)).toEqual([undefined, undefined, [person]]);
  });
});

describe('broadcast.dispatch time box (batch 5)', () => {
  beforeEach(reset);

  it('gives a pending pass about 30 s and queues the next pass when it runs out, after the lock is released', async () => {
    h.timedOut = true;
    const before = Date.now();
    await handleJob(job);
    const deadline = h.deliverOptions?.deadline as number;
    expect(deadline).toBeGreaterThanOrEqual(before + 30_000);
    expect(deadline).toBeLessThanOrEqual(Date.now() + 30_000);
    expect(h.enqueued).toHaveLength(1);
    const [type, payload, options] = h.enqueued[0] as [string, Record<string, unknown>, Record<string, unknown>];
    expect(type).toBe('broadcast.dispatch');
    expect(payload).toMatchObject({ broadcastId: BROADCAST, scope: 'pending', throttles: 0 });
    expect(options).toMatchObject({ tenantId: ACCOUNT, requeueCompleted: true, dedupeKey: `broadcast:${BROADCAST}:next:job-1` });
    expect((options.runAt as Date).getTime()).toBeGreaterThan(Date.now());
    expect(h.unlocked).toBe(1);
  });

  it('never cuts a Retry failed pass (its rows would be picked again)', async () => {
    await handleJob({ ...job, payload: { broadcastId: BROADCAST, scope: 'failed' } } as unknown as Job);
    expect(h.deliverOptions?.deadline).toBeUndefined();
    h.channel = 'instagram';
    await handleJob({ ...job, payload: { broadcastId: BROADCAST, scope: 'all' } } as unknown as Job);
    expect((h.igCalls[0][3] as Record<string, unknown>).deadline).toBeUndefined();
  });

  it('gives an Instagram pending pass the same budget', async () => {
    h.channel = 'instagram';
    await handleJob(job);
    expect((h.igCalls[0][3] as Record<string, unknown>).deadline).toEqual(expect.any(Number));
  });
});

describe('broadcast.dispatch quiet hours (send window)', () => {
  beforeEach(reset);

  it('outside the window the pass sends nothing, takes no lock and waits in one requeued job', async () => {
    h.outsideWindow = true;
    await handleJob(job);
    expect(h.windowWaits).toEqual([[ACCOUNT, BROADCAST, { broadcastId: BROADCAST, scope: 'pending' }, 'job-1']]);
    expect(h.delivered).toBe(0);
    expect(h.claimed).toBe(0);
    expect(h.unlocked).toBe(0);
  });

  it('a pass stopped mid-way asks the window to requeue the rest, without the applied retry id', async () => {
    h.stopped = true;
    await handleJob({ ...job, payload: { broadcastId: BROADCAST, scope: 'failed', retryId: '33333333-3333-4333-8333-33333333333c' } } as unknown as Job);
    expect(h.delivered).toBe(1);
    expect(h.windowWaits).toHaveLength(2);
    expect(h.windowWaits[1]).toEqual([ACCOUNT, BROADCAST, { broadcastId: BROADCAST, scope: 'failed' }, 'job-1']);
    // The window is open, so nothing was queued: the campaign ends, unless it was paused or cancelled.
    expect([h.finalized, h.onlySending]).toEqual([1, true]);
  });

  it('a stopped Instagram pass asks the window to requeue the rest and does not settle', async () => {
    h.channel = 'instagram';
    h.igPass = { sent: 2, failed: 0, remaining: 4, stopped: true };
    await handleJob(job);
    expect(h.windowWaits).toEqual([
      [ACCOUNT, BROADCAST, { broadcastId: BROADCAST, scope: 'pending' }, 'job-1'],
      [ACCOUNT, BROADCAST, { broadcastId: BROADCAST, scope: 'pending' }, 'job-1'],
    ]);
    expect(h.enqueued).toEqual([]);
    expect(h.finalized).toBe(0);
    expect(h.unlocked).toBe(1);
  });
});

describe('broadcast.dispatch after a Meta refusal (batch 5)', () => {
  beforeEach(reset);

  it('paces every send on the number it goes out from', async () => {
    await handleJob(job);
    await (h.deliverOptions?.pace as (number: string) => Promise<void>)('pn-1');
    expect(h.paced).toEqual([[ACCOUNT, 'pn-1']]);
  });

  it('pauses on the template of the A/B version Meta refused, not on version A\'s', async () => {
    h.halted = 'template_unavailable';
    h.haltedTemplate = { name: 'promo_b', language: 'es' };
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await handleJob(job);
    expect(h.halts).toEqual([[expect.objectContaining({ tx: true }), ACCOUNT, { broadcastId: BROADCAST, reason: 'template_unavailable', templateName: 'promo_b', templateLanguage: 'es' }]]);
  });

  it('pauses the campaigns the refusal affects, queues no follow-up pass and does not finalize', async () => {
    h.halted = 'spam_limit';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(handleJob(job)).resolves.toBeUndefined();
    expect(h.halts).toEqual([[expect.objectContaining({ tx: true }), ACCOUNT, { broadcastId: BROADCAST, reason: 'spam_limit', templateName: 'promo', templateLanguage: 'en_US' }]]);
    expect(h.enqueued).toEqual([]);
    expect(h.finalized).toBe(0);
    expect(h.unlocked).toBe(1);
    expect(warn).toHaveBeenCalledWith('[worker] broadcast paused by a Meta refusal', { broadcastId: BROADCAST, reason: 'spam_limit' });
    warn.mockRestore();
  });
});

describe('broadcast.dispatch with cost caps (ie-e)', () => {
  beforeEach(reset);
  afterEach(() => vi.unstubAllEnvs());

  it('counts nothing while the switch is off', async () => {
    for (const value of [undefined, 'TRUE', '1']) {
      vi.stubEnv('CAMPAIGN_COST_CAP_ENABLED', value);
      await handleJob(job);
      expect(h.deliverOptions).not.toHaveProperty('claimCost');
    }
    expect(h.claimers).toEqual([]);
  });

  it('claims the cost of a WhatsApp campaign, never of an Instagram one', async () => {
    vi.stubEnv('CAMPAIGN_COST_CAP_ENABLED', 'true');
    await handleJob(job);
    expect(h.deliverOptions!.claimCost).toBe(claim);
    expect(h.claimers).toEqual([[ACCOUNT, BROADCAST, expect.any(Function)]]);
    h.channel = 'instagram';
    await handleJob(job);
    expect(h.igCalls).toHaveLength(1);
    expect(h.claimers).toHaveLength(1);
  });

  it('queues no follow-up pass and settles nothing after a cap paused the campaign', async () => {
    vi.stubEnv('CAMPAIGN_COST_CAP_ENABLED', 'true');
    h.stopped = true;
    await handleJob(job);
    expect(h.enqueued).toEqual([]);
    expect(h.finalized).toBe(0);
    expect(h.unlocked).toBe(1);
  });
});

describe('broadcast.dispatch of a campaign with a file per person (v3.1-a)', () => {
  beforeEach(() => { reset(); h.mediaKind = 'image'; });

  it('checks the links before it starts sending, and plans again once some were handled', async () => {
    h.mediaPhase = { done: true, worked: true };
    await handleJob(job);
    expect(h.steps).toEqual(['plan', 'links', 'plan']);
    expect(h.mediaCalls[0].slice(0, 3)).toEqual([ACCOUNT, BROADCAST, 'image']);
    expect([h.claimed, h.delivered]).toEqual([1, 1]);
    reset();
    h.mediaKind = 'image';
    await handleJob(job);
    expect(h.steps).toEqual(['plan', 'links']);
    expect(h.delivered).toBe(1);
  });

  it('sends nothing while links are left, and queues one next pass', async () => {
    h.mediaPhase = { done: false, worked: true };
    await handleJob(job);
    expect([h.claimed, h.delivered, h.unlocked]).toEqual([0, 0, 1]);
    expect(h.enqueued).toEqual([['broadcast.dispatch', { broadcastId: BROADCAST, scope: 'pending' },
      expect.objectContaining({ tenantId: ACCOUNT, requeueCompleted: true, dedupeKey: `broadcast:${BROADCAST}:media:job-1` })]]);
  });

  it('waits a minute for links that did not answer', async () => {
    h.mediaPhase = { done: false, worked: false, waiting: true };
    const before = Date.now();
    await handleJob(job);
    expect(h.delivered).toBe(0);
    expect((h.enqueued[0] as unknown[])[1]).toEqual({ broadcastId: BROADCAST, scope: 'pending' });
    expect(((h.enqueued[0] as unknown[])[2] as { runAt: Date }).runAt.getTime()).toBeGreaterThanOrEqual(before + 60_000);
  });

  it('queues a next pass for the people whose link "Retry failed" had no time to open, and only for them', async () => {
    const left = ['33333333-3333-4333-8333-333333333333'];
    h.linksLeft = left;
    const before = Date.now();
    await handleJob({ ...job, payload: { broadcastId: BROADCAST, scope: 'failed', retryId: ACCOUNT } } as unknown as Job);
    expect((h.deliverOptions!.linkDeadline as number) - before).toBeLessThan(31_000);
    expect(h.enqueued).toEqual([['broadcast.dispatch', { broadcastId: BROADCAST, scope: 'failed', throttles: 0, recipientIds: left },
      expect.objectContaining({ tenantId: ACCOUNT, dedupeKey: `broadcast:${BROADCAST}:links:job-1` })]]);
    // That pass plans those people only.
    h.linksLeft = undefined;
    await handleJob({ ...job, payload: (h.enqueued[0] as unknown[])[1] } as unknown as Job);
    expect(h.planOnly).toEqual([undefined, left]);
  });

  it('settles the campaign when a "Retry failed" pass fails for the last time, and only then', async () => {
    h.planError = new Error('database away');
    const run = (attempts: number, scope: string) => handleJob({ ...job, attempts, max_attempts: 5, payload: { broadcastId: BROADCAST, scope } } as unknown as Job);
    await expect(run(1, 'failed')).rejects.toThrow('database away');
    await expect(run(5, 'pending')).rejects.toThrow('database away');
    expect(h.finalized).toBe(0);
    await expect(run(5, 'failed')).rejects.toThrow('database away');
    expect(h.finalized).toBe(1);
  });

  it('a "Retry failed" pass that fails for the last time hands over to the pending people, and logs a settle that fails too', async () => {
    h.planError = new Error('database away');
    h.settleError = new Error('Asha +919800000001');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const run = (attempts: number) => handleJob({ ...job, attempts, max_attempts: 5, payload: { broadcastId: BROADCAST, scope: 'failed', pendingAfter: true } } as unknown as Job);
    await expect(run(4)).rejects.toThrow('database away');
    expect(h.enqueued).toEqual([]);
    await expect(run(5)).rejects.toThrow('database away');
    expect(h.enqueued.map((call) => (call as unknown[])[1])).toEqual([{ broadcastId: BROADCAST, scope: 'pending', throttles: 0 }]);
    // Ids and the kind of error only: its text may hold customer data.
    expect(error.mock.calls).toEqual([['[worker] broadcast retry ended without its last step', { broadcastId: BROADCAST, step: 'settle', error: 'Error' }]]);
    error.mockRestore();
  });

  it('queues the pass of pending people only after the last links pass, so the campaign settles once', async () => {
    const left = ['33333333-3333-4333-8333-333333333333'];
    const run = (payload: unknown) => { h.enqueued = []; return handleJob({ ...job, payload } as unknown as Job); };
    const queued = () => h.enqueued.map((args) => (args as unknown[])[1]);
    const links = { broadcastId: BROADCAST, scope: 'failed', throttles: 0, recipientIds: left, pendingAfter: true };
    const pending = { broadcastId: BROADCAST, scope: 'pending', throttles: 0 };
    h.linksLeft = left;
    h.remaining = 5;
    await run({ broadcastId: BROADCAST, scope: 'failed', retryId: ACCOUNT });
    expect(queued()).toEqual([links]);
    // Still links left: handed on again.
    h.remaining = 0;
    await run(links);
    expect(queued()).toEqual([links]);
    h.linksLeft = undefined;
    await run(links);
    expect(queued()).toEqual([pending]);
    // Everyone of the links pass was handled meanwhile.
    h.planError = new BroadcastError('nothing_to_resume', 'Nobody left', 400);
    await run(links);
    expect(queued()).toEqual([pending]);
    // Meta's rate limit stopped it for an hour: the pending people still get their own pass.
    h.planError = null;
    h.throttled = true;
    await run({ ...links, throttles: 6 });
    expect(queued()).toEqual([pending]);
    h.throttled = false;
    // Without links left the pass is queued as before, with the same payload.
    h.planError = null;
    h.remaining = 5;
    await run({ broadcastId: BROADCAST, scope: 'failed', retryId: ACCOUNT });
    expect(queued()).toEqual([{ broadcastId: BROADCAST, scope: 'pending', retryId: ACCOUNT, throttles: 0 }]);
  });

  it('sends nothing once stopped; a closed send window gets its own wait', async () => {
    h.mediaPhase = { done: false, worked: true, stopped: true };
    await handleJob(job);
    expect([h.claimed, h.delivered]).toEqual([0, 0]);
    expect(h.enqueued).toEqual([]);
    expect(h.windowWaits).toHaveLength(2);
  });

  it('leaves "Retry failed" to the check before each person, and other campaigns alone', async () => {
    await handleJob({ ...job, payload: { broadcastId: BROADCAST, scope: 'failed' } } as unknown as Job);
    h.mediaKind = null;
    await handleJob(job);
    expect(h.mediaCalls).toEqual([]);
    expect(h.delivered).toBe(2);
  });
});

describe('broadcast.dispatch that could not start', () => {
  beforeEach(() => { reset(); h.claimOk = false; });

  it('only returns when the campaign was paused, cancelled or taken', async () => {
    await handleJob(job);
    expect([h.claimed, h.delivered, h.finalized, h.enqueued.length, h.unlocked]).toEqual([1, 0, 0, 0, 1]);
  });

  it('settles the campaign when its template was deleted, and goes on with people who are left', async () => {
    h.deletedTemplate = { left: false };
    await handleJob(job);
    expect([h.delivered, h.finalized, h.enqueued.length]).toEqual([0, 1, 0]);
    h.deletedTemplate = { left: true };
    await handleJob(job);
    expect(h.enqueued.map((args) => (args as unknown[])[1])).toEqual([{ broadcastId: BROADCAST, scope: 'pending', throttles: 0 }]);
    // "Retry failed" leaves pending people to their own pass.
    await handleJob({ ...job, payload: { broadcastId: BROADCAST, scope: 'failed' } } as unknown as Job);
    expect(h.enqueued).toHaveLength(1);
    expect(h.deletedCalls.map((args) => (args[3] as { pending: boolean }).pending)).toEqual([true, true, false]);
  });
});
