// Closing reasons (A04, 229), behind INBOX_CLOSE_TOOLS_ENABLED (resolve-flags.ts): the workspace's list (admins add, rename,
// sort and archive; every member reads it) and the one check of a member's closing, shared by its three ways: the resolve
// route, the bulk route and the plain save of the data client (repositories/crm.ts). Flows, rules and the worker close
// without it. Nothing is deleted, so a closed chat keeps its reason. Names are the workspace's own words and are never logged.
import { Prisma } from '@prisma/client';

import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';

export const CLOSE_REASON_MODES = ['off', 'ask', 'compulsory'] as const;
/** off: never asked; ask: can be skipped; compulsory: a member cannot close without one. */
export type CloseReasonMode = (typeof CLOSE_REASON_MODES)[number];
/** Active reasons per workspace; the table's trigger holds it, and 200 with the archived ones. */
export const MAX_CLOSE_REASONS = 20;
export const MAX_CLOSE_REASON_NAME = 40;
export const CLOSE_REASON_WRITE_LIMIT = { limit: 60, windowMs: 60_000 };

export interface CloseReason {
  id: string;
  name: string;
  position: number;
  archived: boolean;
}

export type CloseReasonErrorCode =
  | 'close_reason_required' | 'invalid_close_reason'
  | 'invalid_name' | 'invalid_archived' | 'invalid_order' | 'name_taken' | 'limit' | 'last_reason' | 'not_found';

export class CloseReasonError extends Error {
  constructor(readonly code: CloseReasonErrorCode, readonly status: 400 | 404 | 409) {
    super(code);
    this.name = 'CloseReasonError';
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ---------------------------------------------------------------- closing

/** The reason a member closes with: an active one of this workspace, or null when none was given. Anything else is refused. */
export async function checkCloseReason(tx: TenantTransaction, accountId: string, value: unknown): Promise<string | null> {
  if (value === undefined || value === null) return null;
  const rows = typeof value === 'string' && UUID.test(value)
    ? await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM conversation_close_reasons
        WHERE account_id=${accountId}::uuid AND id=${value}::uuid AND archived_at IS NULL`
    : [];
  if (!rows[0]) throw new CloseReasonError('invalid_close_reason', 400);
  return rows[0].id;
}

/**
 * Refuses a closing without a reason while the workspace makes it compulsory. Runs in the closing transaction, after the
 * write (a refusal undoes it) and, for many chats, also before the first one. It looks at the chats that are open or that
 * this transaction closed (the trigger stamps resolved_at with its now()), so a chat somebody else closed first is no error.
 * A blocked contact's chat needs no reason: blocking closes it.
 */
export async function requireCloseReason(tx: TenantTransaction, accountId: string, ids: readonly string[]): Promise<void> {
  if (!ids.length) return;
  const missing = await tx.$queryRaw<{ one: number }[]>`SELECT 1 AS one FROM workspace_inbox_settings s
    WHERE s.account_id=${accountId}::uuid AND s.close_reason_mode='compulsory' AND EXISTS (SELECT 1 FROM conversations c
      WHERE c.account_id=s.account_id AND c.id=ANY(${[...ids]}::uuid[]) AND c.close_reason_id IS NULL
        AND (c.status<>'closed' OR c.resolved_at=now())
        AND NOT EXISTS (SELECT 1 FROM contacts ct WHERE ct.account_id=c.account_id AND ct.id=c.contact_id AND ct.blocked_at IS NOT NULL))`;
  if (missing.length) throw new CloseReasonError('close_reason_required', 409);
}

// ---------------------------------------------------------------- the list

/** One writer at a time per workspace, the same lock as the table's trigger: the limit, the order and "compulsory needs a reason". */
async function lockReasons(tx: TenantTransaction, accountId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`conversation_close_reasons:${accountId}`}, 0))`;
}

/** Whether the workspace has an active reason (other than `except`), under the lock until the caller's transaction ends. */
export async function hasActiveReason(tx: TenantTransaction, accountId: string, except: string | null = null): Promise<boolean> {
  await lockReasons(tx, accountId);
  const rows = await tx.$queryRaw<{ one: number }[]>`SELECT 1 AS one FROM conversation_close_reasons
    WHERE account_id=${accountId}::uuid AND archived_at IS NULL AND id IS DISTINCT FROM ${except}::uuid LIMIT 1`;
  return rows.length > 0;
}

/** The active reasons in their order, then the archived ones. */
async function selectReasons(tx: TenantTransaction, accountId: string): Promise<CloseReason[]> {
  return tx.$queryRaw<CloseReason[]>`SELECT id::text AS id,name,position,archived_at IS NOT NULL AS archived
    FROM conversation_close_reasons WHERE account_id=${accountId}::uuid ORDER BY archived_at IS NOT NULL,position,lower(name),id`;
}

async function readMode(tx: TenantTransaction, accountId: string): Promise<CloseReasonMode> {
  const rows = await tx.$queryRaw<{ mode: CloseReasonMode }[]>`SELECT close_reason_mode AS mode FROM workspace_inbox_settings
    WHERE account_id=${accountId}::uuid`;
  return rows[0]?.mode ?? 'off';
}

export async function listCloseReasons(tenant: TenantContext): Promise<{ mode: CloseReasonMode; reasons: CloseReason[] }> {
  return withTenant(tenant, async (tx) => ({
    mode: await readMode(tx, tenant.accountId), reasons: await selectReasons(tx, tenant.accountId),
  }));
}

function parseName(value: unknown): string {
  const name = typeof value === 'string' ? value.normalize('NFC').replace(/\s+/g, ' ').trim() : '';
  // Characters as the database counts them, so an emoji is one.
  if (!name || name.includes('\0') || [...name].length > MAX_CLOSE_REASON_NAME) throw new CloseReasonError('invalid_name', 400);
  return name;
}

const fields = (body: unknown) => (body && typeof body === 'object' && !Array.isArray(body) ? body : {}) as Record<string, unknown>;

/** Maps the table's own refusals: a name already in the list (archived ones too), or the limit. */
function refusal(error: unknown): unknown {
  const text = error instanceof Error ? `${error.message} ${JSON.stringify((error as { meta?: unknown }).meta ?? '')}` : '';
  if (text.includes('conversation_close_reasons_limit')) return new CloseReasonError('limit', 409);
  if (text.includes('conversation_close_reasons_name_key') || /23505|duplicate key/.test(text)) return new CloseReasonError('name_taken', 409);
  return error;
}

/** Adds a reason `{ name }` at the end of the list. */
export async function createCloseReason(tenant: TenantContext, body: unknown): Promise<CloseReason> {
  const name = parseName(fields(body).name);
  try {
    return await withTenant(tenant, async (tx) => {
      await lockReasons(tx, tenant.accountId);
      const rows = await tx.$queryRaw<CloseReason[]>`INSERT INTO conversation_close_reasons(account_id,name,position)
        SELECT ${tenant.accountId}::uuid,${name},COALESCE(max(position)+1,0) FROM conversation_close_reasons
          WHERE account_id=${tenant.accountId}::uuid AND archived_at IS NULL
        RETURNING id::text AS id,name,position,false AS archived`;
      return rows[0];
    });
  } catch (error) {
    throw refusal(error);
  }
}

/** Renames, archives or brings back one reason: `{ name?, archived? }`, at least one. The last active one stays while compulsory. */
export async function updateCloseReason(tenant: TenantContext, id: string, body: unknown): Promise<CloseReason> {
  if (!UUID.test(id)) throw new CloseReasonError('not_found', 404);
  const input = fields(body);
  const { archived } = input;
  if (archived !== undefined && typeof archived !== 'boolean') throw new CloseReasonError('invalid_archived', 400);
  const name = input.name === undefined && archived !== undefined ? null : parseName(input.name);
  try {
    return await withTenant(tenant, async (tx) => {
      await lockReasons(tx, tenant.accountId);
      const current = (await selectReasons(tx, tenant.accountId)).find((reason) => reason.id === id.toLowerCase());
      if (!current) throw new CloseReasonError('not_found', 404);
      if (archived && !current.archived && await readMode(tx, tenant.accountId) === 'compulsory'
        && !await hasActiveReason(tx, tenant.accountId, current.id)) throw new CloseReasonError('last_reason', 409);
      const changes = [
        ...(name === null ? [] : [Prisma.sql`name=${name}`]),
        ...(archived === undefined || archived === current.archived ? []
          // Back at the end of the list: another reason may have its old place.
          : [archived ? Prisma.sql`archived_at=now()` : Prisma.sql`archived_at=NULL,position=(SELECT COALESCE(max(r.position)+1,0)
              FROM conversation_close_reasons r WHERE r.account_id=${tenant.accountId}::uuid AND r.archived_at IS NULL)`]),
      ];
      if (!changes.length) return current;
      const rows = await tx.$queryRaw<CloseReason[]>`UPDATE conversation_close_reasons SET ${Prisma.join(changes, ',')}
        WHERE account_id=${tenant.accountId}::uuid AND id=${current.id}::uuid
        RETURNING id::text AS id,name,position,archived_at IS NOT NULL AS archived`;
      return rows[0];
    });
  } catch (error) {
    throw refusal(error);
  }
}

/** Sorts the list: `{ ids }` holds every active reason exactly once, first shown first. */
export async function reorderCloseReasons(tenant: TenantContext, body: unknown): Promise<CloseReason[]> {
  const { ids } = fields(body);
  if (!Array.isArray(ids) || ids.length > MAX_CLOSE_REASONS || !ids.every((id) => typeof id === 'string' && UUID.test(id)))
    throw new CloseReasonError('invalid_order', 400);
  const order = [...new Set(ids.map((id: string) => id.toLowerCase()))];
  return withTenant(tenant, async (tx) => {
    await lockReasons(tx, tenant.accountId);
    const active = (await selectReasons(tx, tenant.accountId)).filter((reason) => !reason.archived);
    if (order.length !== ids.length || order.length !== active.length || !active.every((reason) => order.includes(reason.id)))
      throw new CloseReasonError('invalid_order', 400);
    await tx.$executeRaw`UPDATE conversation_close_reasons r SET position=o.ord-1 FROM unnest(${order}::uuid[]) WITH ORDINALITY AS o(id,ord)
      WHERE r.account_id=${tenant.accountId}::uuid AND r.id=o.id AND r.position<>o.ord-1`;
    return selectReasons(tx, tenant.accountId);
  });
}
