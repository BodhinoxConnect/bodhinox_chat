// Backlog 276: a workspace's CleverTap connection: connect, what may be sent, the webhook address and its secret, "Send all contacts", disconnect.
//
// The passcode is stored encrypted and the webhook secret as a hash; the app role can read neither and writes none of the tables. Every change
// runs on the worker client after the route has checked the live session and the admin role, and names the workspace besides row-level
// security. The passcode is never returned, logged or shown again; the webhook secret is shown once.
import { createHash, randomBytes } from 'node:crypto';
import { decrypt, encrypt } from '@/lib/whatsapp/encryption';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { auditTx } from '@/lib/payments/ledger';
import {
  CLEVERTAP_EVENTS, CLEVERTAP_FIELDS, HOOK_PATH, type ClevertapErrorCode, type ClevertapEvent, type ClevertapField, type ClevertapRegion,
} from './config';
import { clevertapTest, parseClevertapAuth, type ClevertapAuth } from './api';

const STATUS: Record<ClevertapErrorCode, number> = { invalid_request: 400, invalid_key: 400, not_connected: 404, unreachable: 502, unexpected_answer: 502 };
/** A refusal a route answers with (a fixed code). */
export class ClevertapRequestError extends Error {
  readonly status: number;
  constructor(readonly code: ClevertapErrorCode) {
    super(code);
    this.name = 'ClevertapRequestError';
    this.status = STATUS[code];
  }
}

export interface ClevertapActor { accountId: string; userId: string; role: 'owner' | 'admin' | 'agent' | 'viewer' }

/** A worker transaction for one workspace. No role check: the caller has done it. */
export const clevertapTx = <T>(accountId: string, work: (tx: TenantTransaction) => Promise<T>): Promise<T> =>
  withTenant({ accountId, role: 'owner' }, work, getWorkerPrisma());

const lock = (tx: TenantTransaction, accountId: string) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`clevertap:${accountId}`}, 0))`;

export interface ClevertapConnectionDto {
  status: 'active' | 'key_invalid'; region: ClevertapRegion; project_id: string; webhook_url: string;
  fields: ClevertapField[]; events: ClevertapEvent[]; take_opt_outs: boolean;
  backfill_running: boolean; backfilled_at: string | null;
  last_pushed_at: string | null; last_received_at: string | null; last_error_code: string | null;
  refused_count: number; waiting: number; unclear: number; deletions: number; deletions_refused: number;
}
export interface ClevertapReceiptDto { id: string; status: 'received' | 'done' | 'skipped' | 'failed'; reason: string | null; received_at: string }
export interface ClevertapSettings { connection: ClevertapConnectionDto | null; receipts: ClevertapReceiptDto[] }

type Row = Omit<ClevertapConnectionDto, 'webhook_url' | 'backfilled_at' | 'last_pushed_at' | 'last_received_at' | 'waiting' | 'unclear' | 'deletions' | 'deletions_refused'>
  & { hook_key: string; backfilled_at: Date | null; last_pushed_at: Date | null; last_received_at: Date | null };

export function clevertapHookUrl(key: string): string {
  const base = process.env.APP_URL || process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000';
  return `${new URL(base).origin}${HOOK_PATH}${key}`;
}
export const hashHookSecret = (secret: string): string => createHash('sha256').update(secret).digest('hex');
const newSecret = () => `bct_${randomBytes(32).toString('base64url')}`;
const iso = (d: Date | null) => d?.toISOString() ?? null;

/** What an admin sees: no passcode, no secret. The connection and receipts are read with the admin's own rights, the counts by the worker. */
export async function getClevertapSettings(actor: ClevertapActor): Promise<ClevertapSettings> {
  const { accountId } = actor;
  const own = await withTenant({ accountId, userId: actor.userId, role: actor.role }, async (tx) => {
    const [row] = await tx.$queryRaw<Row[]>`SELECT status, region, project_id, hook_key, fields, events, take_opt_outs, backfill_running, backfilled_at,
      last_pushed_at, last_received_at, last_error_code, refused_count FROM clevertap_connections WHERE account_id=${accountId}::uuid`;
    const receipts = row ? await tx.$queryRaw<(Omit<ClevertapReceiptDto, 'received_at'> & { received_at: Date })[]>`
      SELECT id::text AS id, status, reason, received_at FROM clevertap_receipts WHERE account_id=${accountId}::uuid
      ORDER BY received_at DESC, id DESC LIMIT 20` : [];
    return { row, receipts };
  });
  if (!own.row) return { connection: null, receipts: [] };
  const [counts] = await clevertapTx(accountId, (tx) => tx.$queryRaw<{ waiting: number; unclear: number; deletions: number; deletions_refused: number }[]>`
    SELECT count(*) FILTER (WHERE state<>'unclear')::int AS waiting, count(*) FILTER (WHERE state='unclear')::int AS unclear,
      (SELECT count(*)::int FROM clevertap_deletions WHERE account_id=${accountId}::uuid) AS deletions,
      (SELECT count(*)::int FROM clevertap_deletions WHERE account_id=${accountId}::uuid AND refused_at IS NOT NULL) AS deletions_refused
    FROM clevertap_outbox WHERE account_id=${accountId}::uuid`);
  const { hook_key, ...row } = own.row;
  return {
    connection: { ...row, ...counts, webhook_url: clevertapHookUrl(hook_key), backfilled_at: iso(row.backfilled_at),
      last_pushed_at: iso(row.last_pushed_at), last_received_at: iso(row.last_received_at) },
    receipts: own.receipts.map((r) => ({ ...r, received_at: r.received_at.toISOString() })),
  };
}

/**
 * Tests the passcode with CleverTap (nothing is stored there), then stores it. Answers the webhook secret of a new connection, once; a new
 * passcode for the same project keeps the address, the secret and the choices. Another project starts again: its own address and choices.
 */
export async function connectClevertap(actor: ClevertapActor, body: unknown): Promise<{ secret: string | null }> {
  const auth = parseClevertapAuth(body);
  if (!auth) throw new ClevertapRequestError('invalid_request');
  const test = await clevertapTest(auth);
  if (!test.ok) throw new ClevertapRequestError(test.status === 'key_invalid' ? 'invalid_key' : test.status === 'refused' ? 'unexpected_answer' : 'unreachable');
  const sealed = encrypt(auth.passcode);
  const { accountId, userId } = actor;
  return clevertapTx(accountId, async (tx) => {
    await lock(tx, accountId);
    const [same] = await tx.$queryRaw<{ id: string }[]>`UPDATE clevertap_connections SET passcode_enc=${sealed}, connected_by=${userId}::uuid, connected_at=now(),
        -- Nothing was collected while the passcode was refused, so a workspace that had sent all its contacts sends them again.
        backfill_running=backfill_running OR (status='key_invalid' AND backfilled_at IS NOT NULL),
        backfill_after=CASE WHEN backfill_running THEN backfill_after END,
        status='active', last_error_code=NULL, failure_count=0, next_push_at=now()
      WHERE account_id=${accountId}::uuid AND region=${auth.region} AND project_id=${auth.projectId} RETURNING id::text AS id`;
    if (same) {
      await tx.$executeRaw`UPDATE clevertap_deletions SET refused_at=NULL WHERE account_id=${accountId}::uuid`;
      await auditTx(tx, accountId, userId, 'integrations.clevertap_connect', same.id, { same_project: true });
      return { secret: null };
    }
    await clearTx(tx, accountId);
    const secret = newSecret();
    const [row] = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO clevertap_connections(account_id, region, project_id, passcode_enc, hook_key, hook_secret_hash, connected_by)
      VALUES(${accountId}::uuid, ${auth.region}, ${auth.projectId}, ${sealed}, ${randomBytes(24).toString('base64url')}, ${hashHookSecret(secret)}, ${userId}::uuid)
      RETURNING id::text AS id`;
    await auditTx(tx, accountId, userId, 'integrations.clevertap_connect', row.id, { same_project: false });
    return { secret };
  });
}

/** The connection and everything waiting for it. */
async function clearTx(tx: TenantTransaction, accountId: string): Promise<string | null> {
  const [row] = await tx.$queryRaw<{ id: string }[]>`DELETE FROM clevertap_connections WHERE account_id=${accountId}::uuid RETURNING id::text AS id`;
  await tx.$executeRaw`DELETE FROM clevertap_outbox WHERE account_id=${accountId}::uuid`;
  await tx.$executeRaw`DELETE FROM clevertap_deletions WHERE account_id=${accountId}::uuid`;
  await tx.$executeRaw`DELETE FROM clevertap_receipts WHERE account_id=${accountId}::uuid`;
  return row?.id ?? null;
}

const subset = <T extends string>(value: unknown, all: readonly T[]): T[] | null =>
  Array.isArray(value) && value.every((v) => (all as readonly unknown[]).includes(v)) ? all.filter((v) => value.includes(v)) : null;

/** One change by an admin to the workspace's own connection; 404 when there is none. */
async function change(actor: ClevertapActor, action: string, metadata: Record<string, string | boolean>, run: (tx: TenantTransaction) => Promise<{ id: string }[]>): Promise<void> {
  await clevertapTx(actor.accountId, async (tx) => {
    await lock(tx, actor.accountId);
    const [row] = await run(tx);
    if (!row) throw new ClevertapRequestError('not_connected');
    await auditTx(tx, actor.accountId, actor.userId, action, row.id, metadata);
  });
}

/** What may be sent, and whether an opt-out in CleverTap counts here. */
export async function saveClevertapChoices(actor: ClevertapActor, body: unknown): Promise<void> {
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {};
  const fields = subset(b.fields, CLEVERTAP_FIELDS), events = subset(b.events, CLEVERTAP_EVENTS), take = b.take_opt_outs;
  if (!fields || !events || typeof take !== 'boolean') throw new ClevertapRequestError('invalid_request');
  await change(actor, 'integrations.clevertap_choices', { fields: fields.join(','), events: events.join(','), take_opt_outs: take },
    (tx) => tx.$queryRaw`UPDATE clevertap_connections SET fields=${fields}::text[], events=${events}::text[], take_opt_outs=${take}
      WHERE account_id=${actor.accountId}::uuid RETURNING id::text AS id`);
}

/** Every contact, 1,000 at a time; pressed again while it runs, it goes on where it is. */
export const sendAllContacts = (actor: ClevertapActor): Promise<void> => change(actor, 'integrations.clevertap_send_all', {},
  (tx) => tx.$queryRaw`UPDATE clevertap_connections SET backfill_after=CASE WHEN backfill_running THEN backfill_after END, backfill_running=true
    WHERE account_id=${actor.accountId}::uuid AND status='active' RETURNING id::text AS id`);

/** A new webhook secret; the old one stops working at once. */
export async function rotateClevertapSecret(actor: ClevertapActor): Promise<string> {
  const secret = newSecret();
  await change(actor, 'integrations.clevertap_secret', {}, (tx) => tx.$queryRaw`UPDATE clevertap_connections SET hook_secret_hash=${hashHookSecret(secret)}
    WHERE account_id=${actor.accountId}::uuid RETURNING id::text AS id`);
  return secret;
}

/** Removes the passcode, the address and all that waits. Works while the switch is off. What was sent stays in CleverTap. */
export async function disconnectClevertap(actor: ClevertapActor): Promise<void> {
  await clevertapTx(actor.accountId, async (tx) => {
    await lock(tx, actor.accountId);
    const id = await clearTx(tx, actor.accountId);
    if (id) await auditTx(tx, actor.accountId, actor.userId, 'integrations.clevertap_disconnect', id, {});
  });
}

/** The stored passcode in use (worker only), or null when it cannot be read any more. */
export function storedClevertapAuth(row: { region: string; project_id: string; passcode_enc: string }): ClevertapAuth | null {
  try {
    return parseClevertapAuth({ region: row.region, projectId: row.project_id, passcode: decrypt(row.passcode_enc) });
  } catch {
    return null;
  }
}
