// Stage 5 (5G): POST /api/v1/contacts/{id}/flows starts an active flow for a
// contact from outside (a lead pushed from a form, a CRM, Zapier).
//
// The route checks the key's workspace owns the contact and the flow, picks
// the contact's most recent conversation on a channel the flow runs on, and
// queues one `api.start_flow` job before answering 202. The job's dedupe key
// comes from the key id and the Idempotency-Key header, so a repeated request
// queues once; the job starts the run through startFlowById with a synthetic
// start event whose id is derived from the same key and looks for a run with
// that id first, so a retried job never starts a second run. The flow's own steps then apply every channel rule
// (the Instagram window is re-checked before each send).

import { createHash, randomUUID } from 'node:crypto';
import type { DataClient } from '@/lib/data/types';
import { assertLiveEffects } from '@/lib/runtime/dry-run-guard';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { instagramAutomationAllowed } from '@/lib/contacts/channel-consent';
import { runsNoAutomation } from '@/lib/webchat/channel-guard';

export const API_START_FLOW_JOB = 'api.start_flow';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A printable Idempotency-Key header of 1-200 characters. */
const IDEMPOTENCY_KEY = /^[\x21-\x7e]{1,200}$/;

export type StartFlowRefusal = 'contact_not_found' | 'flow_not_found' | 'flow_not_active' | 'no_conversation' | 'bad_request';

export type StartFlowPrepared =
  | { ok: true; conversationId: string; channel: 'whatsapp' | 'instagram' }
  | { ok: false; reason: StartFlowRefusal };

/** The Idempotency-Key header when valid, null when absent; 'invalid' otherwise. */
export function idempotencyKeyOf(request: Request): string | null | 'invalid' {
  const raw = request.headers.get('idempotency-key');
  if (raw === null) return null;
  const value = raw.trim();
  return IDEMPOTENCY_KEY.test(value) ? value : 'invalid';
}

export const digest = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 40);

/** Which channels a flow's channel_scope runs on, of those the API starts a flow in: none for a website chat or Messenger flow. */
export function scopeChannels(scope: unknown): Array<'whatsapp' | 'instagram'> {
  if (scope === 'webchat' || scope === 'messenger') return [];
  if (scope === 'instagram') return ['instagram'];
  if (scope === 'any') return ['whatsapp', 'instagram'];
  return ['whatsapp'];
}

/**
 * Checks, with the key's tenant-scoped client, that the contact and the
 * active flow are this workspace's and finds the conversation to run on.
 */
export async function prepareStartFlow(db: DataClient, accountId: string, contactId: string, flowId: string): Promise<StartFlowPrepared> {
  if (!UUID.test(contactId)) return { ok: false, reason: 'contact_not_found' };
  if (!UUID.test(flowId)) return { ok: false, reason: 'bad_request' };
  const contact = await db.from('contacts').select('id').eq('id', contactId).eq('account_id', accountId).maybeSingle();
  if (contact.error) throw new Error('Contact lookup failed');
  if (!contact.data) return { ok: false, reason: 'contact_not_found' };
  const flow = await db.from('flows').select('id, status, channel_scope').eq('id', flowId).eq('account_id', accountId).maybeSingle();
  if (flow.error) throw new Error('Flow lookup failed');
  const row = flow.data as { status?: string; channel_scope?: string | null } | null;
  // Another workspace's flow reads as missing (never revealed); an own flow that is not live is a conflict.
  if (!row) return { ok: false, reason: 'flow_not_found' };
  if (row.status !== 'active') return { ok: false, reason: 'flow_not_active' };
  const channels = scopeChannels(row.channel_scope ?? 'whatsapp');
  const conversations = await db.from('conversations').select('id, channel, last_message_at')
    .eq('account_id', accountId).eq('contact_id', contactId)
    .order('last_message_at', { ascending: false, nullsFirst: false }).limit(20);
  if (conversations.error) throw new Error('Conversation lookup failed');
  for (const c of (conversations.data ?? []) as Array<{ id: string; channel: string | null }>) {
    // Website chat runs no flows (v1.2-w2): a contact with only a web chat ends in no_conversation.
    if (runsNoAutomation(c.channel)) continue;
    const channel = c.channel === 'instagram' ? 'instagram' : 'whatsapp';
    if (channels.includes(channel)) return { ok: true, conversationId: c.id, channel };
  }
  return { ok: false, reason: 'no_conversation' };
}

/**
 * Queues the start (before the 202). One job per key id and Idempotency-Key; a
 * fresh one without the header. Inserted directly (like the other durable
 * job writers) because enqueueJob only knows the core job types; the worker
 * runs it through handleApiStartFlowJob. Returns the job id.
 */
export async function queueStartFlow(args: { accountId: string; keyId: string; idempotencyKey: string | null; contactId: string;
  conversationId: string; flowId: string }): Promise<string> {
  assertLiveEffects('job');
  const request = args.idempotencyKey ? digest(`${args.keyId}:${args.idempotencyKey}`) : randomUUID().replace(/-/g, '');
  const payload = JSON.stringify({
    contactId: args.contactId, conversationId: args.conversationId, flowId: args.flowId, request,
    fingerprint: digest(`${args.contactId}:${args.flowId}`),
  });
  const dedupeKey = `api-flow:${args.accountId}:${request}`;
  const prisma = getWorkerPrisma();
  const inserted = await prisma.$queryRaw<{ id: string }[]>`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,max_attempts)
    VALUES(${API_START_FLOW_JOB},${args.accountId}::uuid,${payload}::jsonb,${dedupeKey},5)
    ON CONFLICT(dedupe_key) DO NOTHING RETURNING id::text AS id`;
  if (inserted[0]) return inserted[0].id;
  // A repeated request: the job queued the first time (same workspace and type only).
  const existing = await prisma.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM jobs
    WHERE dedupe_key=${dedupeKey} AND type=${API_START_FLOW_JOB} AND tenant_id=${args.accountId}::uuid`;
  if (!existing[0]) throw new Error('Job dedupe identity mismatch');
  return existing[0].id;
}

/** The fingerprint of a queued job's request, to tell a repeated key from a reused one. */
export async function queuedFingerprint(accountId: string, jobId: string): Promise<string | null> {
  const rows = await getWorkerPrisma().$queryRaw<{ fingerprint: string | null }[]>`
    SELECT payload->>'fingerprint' AS fingerprint FROM jobs WHERE id=${jobId}::uuid AND tenant_id=${accountId}::uuid`;
  return rows[0]?.fingerprint ?? null;
}

/**
 * How the run a synthetic start event already started stands, or null when it started none. Read before every start
 * (this job and the incoming webhook job): the engine refuses a second run only while the first is active, so a retry
 * after a short flow ended would run it again.
 */
export async function startedRunStatus(accountId: string, contactId: string, flowId: string, startId: string): Promise<string | null> {
  const [run] = await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<{ status: string }[]>`
    SELECT r.status FROM flow_runs r JOIN flow_run_events e ON e.account_id=r.account_id AND e.flow_run_id=r.id
    WHERE r.account_id=${accountId}::uuid AND r.contact_id=${contactId}::uuid AND r.flow_id=${flowId}::uuid
      AND e.event_type='started' AND e.payload->>'meta_message_id'=${startId} LIMIT 1`, getWorkerPrisma());
  return run?.status ?? null;
}

/** The `api.start_flow` job. Ids are re-checked inside the job's tenant; a stale request is a no-op. */
export async function handleApiStartFlowJob(accountId: string, payload: Record<string, unknown>): Promise<void> {
  const { contactId, conversationId, flowId, request } = payload;
  if (typeof contactId !== 'string' || !UUID.test(contactId) || typeof conversationId !== 'string' || !UUID.test(conversationId)
    || typeof flowId !== 'string' || !UUID.test(flowId) || typeof request !== 'string' || !/^[a-f0-9]{32,40}$/.test(request))
    throw new Error('Invalid api.start_flow contract');
  const startId = `api-start:${request}`;
  if (await startedRunStatus(accountId, contactId, flowId, startId)) {
    console.info('[api start flow] skipped', { reason: 'already_started' });
    return;
  }
  const flow = await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<{ user_id: string; channel: string | null }[]>`
    SELECT f.user_id::text AS user_id, c.channel FROM flows f
    JOIN conversations c ON c.account_id=f.account_id AND c.id=${conversationId}::uuid AND c.contact_id=${contactId}::uuid
    WHERE f.account_id=${accountId}::uuid AND f.id=${flowId}::uuid AND f.status='active'`, getWorkerPrisma());
  if (!flow[0]) {
    console.info('[api start flow] skipped', { reason: 'flow_or_conversation_gone' });
    return;
  }
  // A contact unsubscribed from Instagram automation gets no flow there.
  if (flow[0].channel === 'instagram' && !(await instagramAutomationAllowed(accountId, contactId))) {
    console.info('[api start flow] skipped', { reason: 'instagram_opted_out' });
    return;
  }
  // Imported lazily: the engine's module graph is large.
  const { startFlowById } = await import('@/lib/flows/engine');
  const result = await startFlowById({
    accountId, userId: flow[0].user_id, contactId, conversationId, flowId, entryLimit: true,
    // The synthetic start event, written on the run: what startedRunStatus looks for.
    message: { kind: 'text', text: '', meta_message_id: startId },
  });
  console.info('[api start flow] done', { outcome: result.outcome });
}
