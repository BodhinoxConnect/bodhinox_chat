// Incoming webhook links: settings storage (admin, under tenant RLS). Raw SQL with explicit columns: the app role
// may not read token_hash, the mapped values or the dedupe key. Every change writes one audit row (ids only).
import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { NOT_PRODUCT_TEMPLATE } from '@/lib/whatsapp/not-product-template';

import type { TenantContext, TenantTransaction } from '@/lib/db/tenant';
import {
  DEFAULT_HOURLY_CAP, HOOK_ACTIONS, MAX_HOOKS, MAX_HOURLY_CAP, RECEIPTS_PAGE_SIZE, type HookAction, type HookStatus,
} from './config';
import { HookInputError, parseMapping, type HookMapping } from './mapping';
import { generateHookToken } from './token';

export interface HookConfig {
  name: string;
  enabled: boolean;
  action: HookAction;
  mapping: HookMapping;
  template_name: string | null;
  template_language: string | null;
  whatsapp_config_id: string | null;
  flow_id: string | null;
  default_country_code: string | null;
  hourly_cap: number;
}

export interface HookRow extends HookConfig {
  id: string;
  token_prefix: string;
  created_at: string;
  updated_at: string;
  last_received_at: string | null;
}

export type HookCounts = Partial<Record<HookStatus, number>>;

export interface HookReceipt {
  id: string;
  status: HookStatus;
  reason: string | null;
  consent: boolean | null;
  contact_id: string | null;
  received_at: string;
  settled_at: string | null;
}

/** An admin's live tenant identity. */
export type HookActor = TenantContext & { userId: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);

const COLUMNS = Prisma.raw(`id::text AS id, name, token_prefix, enabled, action, mapping, template_name, template_language,
  whatsapp_config_id::text AS whatsapp_config_id, flow_id::text AS flow_id, default_country_code, hourly_cap,
  created_at, updated_at, last_received_at`);

/** An admin's "was sent" accepts the send intent, not the receipt: such a receipt reads as done. */
const INTENT_JOIN = Prisma.sql`LEFT JOIN outbound_intents i ON r.status='needs_review' AND i.account_id=r.account_id
  AND i.idempotency_key = r.account_id::text || ':hook:' || r.id::text AND i.status='accepted'`;
const SHOWN_STATUS = Prisma.sql`CASE WHEN i.id IS NOT NULL THEN 'done' ELSE r.status END`;

type RawHook = Omit<HookRow, 'created_at' | 'updated_at' | 'last_received_at'> & { created_at: Date; updated_at: Date; last_received_at: Date | null };
const toHook = (row: RawHook): HookRow => ({
  ...row,
  created_at: row.created_at.toISOString(),
  updated_at: row.updated_at.toISOString(),
  last_received_at: row.last_received_at?.toISOString() ?? null,
});

const blank = (v: unknown) => v === undefined || v === null || v === '';

/**
 * Validates link settings from the browser and re-checks every id against this workspace. Another workspace's
 * template, flow, number or custom field reads as "not found". Settings the action does not use are cleared.
 */
export async function validateHookConfig(tx: TenantTransaction, accountId: string, input: unknown): Promise<HookConfig> {
  const b = input && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
  const name = typeof b.name === 'string' ? b.name.replaceAll('\u0000', '').trim() : '';
  if (!name || name.length > 80) throw new HookInputError('invalid_name');
  if (!(HOOK_ACTIONS as readonly unknown[]).includes(b.action)) throw new HookInputError('invalid_action');
  const action = b.action as HookAction;
  const cap = blank(b.hourly_cap) ? DEFAULT_HOURLY_CAP : b.hourly_cap;
  if (typeof cap !== 'number' || !Number.isInteger(cap) || cap < 1 || cap > MAX_HOURLY_CAP) throw new HookInputError('invalid_cap');
  const country = blank(b.default_country_code) ? null : b.default_country_code;
  if (country !== null && (typeof country !== 'string' || !/^[1-9][0-9]{0,2}$/.test(country))) throw new HookInputError('invalid_country_code');
  const mapping = parseMapping(b.mapping);
  if (action !== 'send_template') delete mapping.variables;

  const fieldIds = (mapping.custom_fields ?? []).map((f) => f.field_id);
  if (fieldIds.length) {
    const [found] = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM custom_fields
      WHERE account_id=${accountId}::uuid AND id = ANY(${fieldIds}::uuid[])`;
    if (found?.n !== fieldIds.length) throw new HookInputError('field_not_found');
  }

  let numberId: string | null = null;
  if (action !== 'save_contact' && !blank(b.whatsapp_config_id)) {
    const rows = isUuid(b.whatsapp_config_id) ? await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM whatsapp_config
      WHERE account_id=${accountId}::uuid AND id=${b.whatsapp_config_id}::uuid` : [];
    if (!rows[0]) throw new HookInputError('number_not_found');
    numberId = rows[0].id;
  }

  let templateName: string | null = null;
  let templateLanguage: string | null = null;
  if (action === 'send_template') {
    const wanted = b.template_name;
    const language = blank(b.template_language) ? null : b.template_language;
    const valid = typeof wanted === 'string' && /^[a-z0-9_]{1,512}$/.test(wanted)
      && (language === null || (typeof language === 'string' && /^[A-Za-z]{2,3}(_[A-Za-z0-9]{2,8})?$/.test(language)));
    const rows = valid ? await tx.$queryRaw<{ name: string }[]>`SELECT name FROM message_templates
      WHERE account_id=${accountId}::uuid AND name=${wanted} AND ${NOT_PRODUCT_TEMPLATE}
        AND (${language as string | null}::text IS NULL OR language=${language as string | null}::text) LIMIT 1` : [];
    if (!rows[0]) throw new HookInputError('template_not_found');
    templateName = rows[0].name;
    templateLanguage = language as string | null;
  }

  let flowId: string | null = null;
  if (action === 'start_flow') {
    const rows = isUuid(b.flow_id) ? await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM flows
      WHERE account_id=${accountId}::uuid AND id=${b.flow_id}::uuid` : [];
    if (!rows[0]) throw new HookInputError('flow_not_found');
    flowId = rows[0].id;
  }

  return {
    name, enabled: b.enabled !== false, action, mapping, template_name: templateName, template_language: templateLanguage,
    whatsapp_config_id: numberId, flow_id: flowId, default_country_code: country, hourly_cap: cap,
  };
}

async function audit(tx: TenantTransaction, actor: HookActor, action: string, hookId: string): Promise<void> {
  await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
    VALUES(${actor.accountId}::uuid,${actor.userId}::uuid,${action},${hookId},'{}'::jsonb)`;
}

export async function listHooks(tx: TenantTransaction, accountId: string): Promise<HookRow[]> {
  const rows = await tx.$queryRaw<RawHook[]>`SELECT ${COLUMNS} FROM incoming_hooks
    WHERE account_id=${accountId}::uuid ORDER BY created_at, id`;
  return rows.map(toHook);
}

export async function getHook(tx: TenantTransaction, accountId: string, id: string): Promise<HookRow | null> {
  const rows = await tx.$queryRaw<RawHook[]>`SELECT ${COLUMNS} FROM incoming_hooks
    WHERE account_id=${accountId}::uuid AND id=${id}::uuid`;
  return rows[0] ? toHook(rows[0]) : null;
}

/** Receipts of the last 24 hours by status, per link. */
export async function receiptCounts24h(tx: TenantTransaction, accountId: string): Promise<Map<string, HookCounts>> {
  const rows = await tx.$queryRaw<{ hook_id: string; status: HookStatus; n: number }[]>`
    SELECT r.hook_id::text AS hook_id, ${SHOWN_STATUS} AS status, count(*)::int AS n
    FROM incoming_hook_receipts r ${INTENT_JOIN}
    WHERE r.account_id=${accountId}::uuid AND r.received_at > now() - interval '24 hours' GROUP BY 1, 2`;
  const out = new Map<string, HookCounts>();
  for (const { hook_id: id, status, n } of rows) out.set(id, { ...out.get(id), [status]: n });
  return out;
}

/** Creates a link and returns its token once. At most MAX_HOOKS per workspace (counted under a lock). */
export async function createHook(tx: TenantTransaction, actor: HookActor, input: unknown): Promise<{ hook: HookRow; token: string }> {
  const { accountId } = actor;
  const c = await validateHookConfig(tx, accountId, input);
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`incoming_hooks:${accountId}`}))`;
  const [count] = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM incoming_hooks WHERE account_id=${accountId}::uuid`;
  if ((count?.n ?? 0) >= MAX_HOOKS) throw new HookInputError('hook_limit');
  const token = generateHookToken();
  const id = randomUUID();
  const rows = await tx.$queryRaw<RawHook[]>`INSERT INTO incoming_hooks(id,account_id,name,token_hash,token_prefix,enabled,action,mapping,
      template_name,template_language,whatsapp_config_id,flow_id,default_country_code,hourly_cap,created_by)
    VALUES(${id}::uuid,${accountId}::uuid,${c.name},${token.hash},${token.prefix},${c.enabled},${c.action},${JSON.stringify(c.mapping)}::jsonb,
      ${c.template_name},${c.template_language},${c.whatsapp_config_id}::uuid,${c.flow_id}::uuid,${c.default_country_code},${c.hourly_cap},${actor.userId}::uuid)
    RETURNING ${COLUMNS}`;
  await audit(tx, actor, 'incoming_hook.created', id);
  return { hook: toHook(rows[0]), token: token.plaintext };
}

/** Changes the given settings; null when the link is not this workspace's. */
export async function updateHook(tx: TenantTransaction, actor: HookActor, id: string, patch: Record<string, unknown>): Promise<HookRow | null> {
  const { accountId } = actor;
  // Locked until the end of this change: every column is written back, so a concurrent edit must be read, not undone.
  const [locked] = await tx.$queryRaw<RawHook[]>`SELECT ${COLUMNS} FROM incoming_hooks
    WHERE account_id=${accountId}::uuid AND id=${id}::uuid FOR UPDATE`;
  if (!locked) return null;
  const current = toHook(locked);
  // Turning a link off must work even when its template or flow is gone, so a lone switch is not validated further.
  const onlySwitch = Object.keys(patch).length === 1 && typeof patch.enabled === 'boolean';
  const c: HookConfig = onlySwitch ? { ...current, enabled: patch.enabled as boolean }
    : await validateHookConfig(tx, accountId, { ...current, ...patch });
  const rows = await tx.$queryRaw<RawHook[]>`UPDATE incoming_hooks SET name=${c.name}, enabled=${c.enabled}, action=${c.action},
      mapping=${JSON.stringify(c.mapping)}::jsonb, template_name=${c.template_name}, template_language=${c.template_language},
      whatsapp_config_id=${c.whatsapp_config_id}::uuid, flow_id=${c.flow_id}::uuid, default_country_code=${c.default_country_code},
      hourly_cap=${c.hourly_cap}, updated_at=now()
    WHERE account_id=${accountId}::uuid AND id=${id}::uuid RETURNING ${COLUMNS}`;
  if (!rows[0]) return null;
  await audit(tx, actor, 'incoming_hook.updated', id);
  return toHook(rows[0]);
}

/** Removes a link and its receipts. */
export async function deleteHook(tx: TenantTransaction, actor: HookActor, id: string): Promise<boolean> {
  const removed = await tx.$executeRaw`DELETE FROM incoming_hooks WHERE account_id=${actor.accountId}::uuid AND id=${id}::uuid`;
  if (!removed) return false;
  await audit(tx, actor, 'incoming_hook.deleted', id);
  return true;
}

/** A new token; the old address stops working at once. Null when the link is not this workspace's. */
export async function regenerateHookToken(tx: TenantTransaction, actor: HookActor, id: string): Promise<string | null> {
  const token = generateHookToken();
  const changed = await tx.$executeRaw`UPDATE incoming_hooks SET token_hash=${token.hash}, token_prefix=${token.prefix}, updated_at=now()
    WHERE account_id=${actor.accountId}::uuid AND id=${id}::uuid`;
  if (!changed) return null;
  await audit(tx, actor, 'incoming_hook.token_regenerated', id);
  return token.plaintext;
}

/** One page of a link's receipts, newest first; null when the link is not this workspace's. Never the mapped values. */
export async function listReceipts(tx: TenantTransaction, accountId: string, hookId: string, page: number):
Promise<{ receipts: HookReceipt[]; total: number } | null> {
  if (!(await getHook(tx, accountId, hookId))) return null;
  const [count] = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM incoming_hook_receipts
    WHERE account_id=${accountId}::uuid AND hook_id=${hookId}::uuid`;
  const rows = await tx.$queryRaw<(Omit<HookReceipt, 'received_at' | 'settled_at'> & { received_at: Date; settled_at: Date | null })[]>`
    SELECT r.id::text AS id, ${SHOWN_STATUS} AS status, CASE WHEN i.id IS NULL THEN r.reason END AS reason, r.consent,
      r.contact_id::text AS contact_id, r.received_at, r.settled_at
    FROM incoming_hook_receipts r ${INTENT_JOIN}
    WHERE r.account_id=${accountId}::uuid AND r.hook_id=${hookId}::uuid
    ORDER BY r.received_at DESC, r.id DESC LIMIT ${RECEIPTS_PAGE_SIZE} OFFSET ${(page - 1) * RECEIPTS_PAGE_SIZE}`;
  return {
    receipts: rows.map((r) => ({ ...r, received_at: r.received_at.toISOString(), settled_at: r.settled_at?.toISOString() ?? null })),
    total: count?.n ?? 0,
  };
}
