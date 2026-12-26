// v2.2-f website pop-ups, the admin side (web_popups): list, read, create, update, soft delete, and who used one. Every
// function runs inside the caller's withTenant transaction (member role) and filters by account_id; RLS admin_write is the
// second line of defence. Each write records one audit row (ids and field names only, never a text). Nothing is logged.
import { Prisma } from '@prisma/client';
import { assertFeature, getEntitlements } from '@/lib/billing/entitlements';
import type { TenantTransaction } from '@/lib/db/tenant';
import { waMeDigits } from '@/lib/whatsapp/chat-link';
import { MAX_POPUPS_PER_WIDGET } from './config';
import { parsePopupRow, type PopupInput, type PopupPatch, type WebPopup } from './popups';
import { WebchatError } from './widgets';

type Actor = { accountId: string; userId: string };

/** A pop-up as the settings page shows it. */
export interface PopupRow extends WebPopup {
  created_at: string;
  updated_at: string;
  /** Codes made (clicks on the button) and codes a WhatsApp message claimed; unclaimed codes are deleted after about a month. */
  stats: { codes: number; claimed: number };
}
export interface PopupNumber { id: string; phone: string }
export type PopupLeadStatus = 'waiting' | 'claimed' | 'duplicate' | 'expired';
export interface PopupLead {
  created_at: string;
  page_path: string | null;
  status: PopupLeadStatus;
  contact_id: string | null;
  /** What the visitor typed, never verified; gone once the code is claimed. */
  typed_phone: string | null;
}

const COLUMNS = Prisma.sql`p.id::text AS id, p.name, p.kind, p.enabled, p.position, p.whatsapp_config_id::text AS whatsapp_config_id, p.content,
  p.rules, p.message_text, p.reply_text, p.created_at, p.updated_at,
  (SELECT count(*)::int FROM web_popup_codes c WHERE c.account_id=p.account_id AND c.popup_id=p.id) AS codes,
  (SELECT count(*)::int FROM web_popup_codes c WHERE c.account_id=p.account_id AND c.popup_id=p.id AND c.claimed_at IS NOT NULL) AS claimed`;

type Row = Record<string, unknown> & { created_at: Date; updated_at: Date; codes: number; claimed: number };
const toRow = (row: Row): PopupRow => ({ ...parsePopupRow(row), created_at: row.created_at.toISOString(), updated_at: row.updated_at.toISOString(),
  stats: { codes: row.codes, claimed: row.claimed } });

const audit = (tx: TenantTransaction, ctx: Actor, action: string, id: string, metadata: Record<string, unknown>) =>
  tx.$executeRaw(Prisma.sql`INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
    VALUES(${ctx.accountId}::uuid, ${ctx.userId}::uuid, ${action}, ${id}, ${JSON.stringify(metadata)}::jsonb)`);

/** The live widget's public key; not_found for a deleted one or another workspace's. */
async function widgetKey(tx: TenantTransaction, accountId: string, widgetId: string): Promise<string> {
  const [widget] = await tx.$queryRaw<{ public_key: string }[]>`SELECT public_key FROM web_widgets
    WHERE account_id=${accountId}::uuid AND id=${widgetId}::uuid AND deleted_at IS NULL`;
  if (!widget) throw new WebchatError('not_found');
  return widget.public_key;
}

const USABLE_NUMBER = Prisma.sql`NOT (w.status='disconnected' AND w.access_token='')`;

/** A number of this workspace that was not removed and that wa.me can open. */
async function assertNumber(tx: TenantTransaction, accountId: string, id: string): Promise<void> {
  const [row] = await tx.$queryRaw<{ phone: string | null }[]>`SELECT w.display_phone_number AS phone FROM whatsapp_config w
    WHERE w.account_id=${accountId}::uuid AND w.id=${id}::uuid AND ${USABLE_NUMBER}`;
  if (!waMeDigits(row?.phone)) throw new WebchatError('number_not_found');
}

/** The numbers a pop-up may open, as +<digits>. */
export async function listPopupNumbers(tx: TenantTransaction, accountId: string): Promise<PopupNumber[]> {
  const rows = await tx.$queryRaw<{ id: string; phone: string | null }[]>`SELECT w.id::text AS id, w.display_phone_number AS phone FROM whatsapp_config w
    WHERE w.account_id=${accountId}::uuid AND ${USABLE_NUMBER} ORDER BY w.is_default DESC, w.created_at, w.id`;
  return rows.flatMap((row) => {
    const digits = waMeDigits(row.phone);
    return digits ? [{ id: row.id, phone: `+${digits}` }] : [];
  });
}

export async function listPopups(tx: TenantTransaction, accountId: string, widgetId: string): Promise<PopupRow[]> {
  await widgetKey(tx, accountId, widgetId);
  const rows = await tx.$queryRaw<Row[]>`SELECT ${COLUMNS} FROM web_popups p
    WHERE p.account_id=${accountId}::uuid AND p.web_widget_id=${widgetId}::uuid AND p.deleted_at IS NULL ORDER BY p.position, p.created_at, p.id`;
  return rows.map(toRow);
}

/** One live pop-up of this widget; not_found for a deleted one, another widget's or another workspace's. */
export async function getPopup(tx: TenantTransaction, accountId: string, widgetId: string, id: string): Promise<PopupRow> {
  const [row] = await tx.$queryRaw<Row[]>`SELECT ${COLUMNS} FROM web_popups p JOIN web_widgets g ON g.account_id=p.account_id AND g.id=p.web_widget_id
      AND g.deleted_at IS NULL
    WHERE p.account_id=${accountId}::uuid AND p.web_widget_id=${widgetId}::uuid AND p.id=${id}::uuid AND p.deleted_at IS NULL`;
  if (!row) throw new WebchatError('not_found');
  return toRow(row);
}

/** Every write answers the widget's public key too, so the route can drop the cached gate. */
export type PopupWrite = { popup: PopupRow; publicKey: string };

export async function createPopup(tx: TenantTransaction, ctx: Actor, widgetId: string, input: PopupInput): Promise<PopupWrite> {
  const publicKey = await widgetKey(tx, ctx.accountId, widgetId);
  assertFeature(await getEntitlements(tx, ctx.accountId), 'web_chat');
  await assertNumber(tx, ctx.accountId, input.whatsapp_config_id);
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`web-popups:${ctx.accountId}:${widgetId}`}, 0))`;
  const [{ live, next }] = await tx.$queryRaw<{ live: number; next: number }[]>`SELECT count(*)::int AS live, LEAST(COALESCE(max(position)+1,0),9)::int AS next
    FROM web_popups WHERE account_id=${ctx.accountId}::uuid AND web_widget_id=${widgetId}::uuid AND deleted_at IS NULL`;
  if (live >= MAX_POPUPS_PER_WIDGET) throw new WebchatError('popup_limit');
  const [{ id }] = await tx.$queryRaw<{ id: string }[]>`INSERT INTO web_popups(account_id, web_widget_id, name, kind, enabled, position, whatsapp_config_id,
      content, rules, message_text, reply_text, created_by)
    VALUES(${ctx.accountId}::uuid, ${widgetId}::uuid, ${input.name}, ${input.kind}, ${input.enabled}, ${next}, ${input.whatsapp_config_id}::uuid,
      ${JSON.stringify(input.content)}::jsonb, ${JSON.stringify(input.rules)}::jsonb, ${input.message_text}, ${input.reply_text}, ${ctx.userId}::uuid)
    RETURNING id::text AS id`;
  await audit(tx, ctx, 'webchat.popup_created', id, { widget_id: widgetId, enabled: input.enabled });
  return { popup: await getPopup(tx, ctx.accountId, widgetId, id), publicKey };
}

/** Switching a pop-up off needs no plan feature and no number (a workspace that lost either can still stop it). */
export async function updatePopup(tx: TenantTransaction, ctx: Actor, widgetId: string, id: string, patch: PopupPatch): Promise<PopupWrite> {
  const publicKey = await widgetKey(tx, ctx.accountId, widgetId);
  const [locked] = await tx.$queryRaw<unknown[]>`SELECT 1 FROM web_popups WHERE account_id=${ctx.accountId}::uuid AND web_widget_id=${widgetId}::uuid
    AND id=${id}::uuid AND deleted_at IS NULL FOR UPDATE`;
  if (!locked) throw new WebchatError('not_found');
  if (!(Object.keys(patch).length === 1 && patch.enabled === false)) assertFeature(await getEntitlements(tx, ctx.accountId), 'web_chat');
  const current = await getPopup(tx, ctx.accountId, widgetId, id);
  const next = { ...current, ...patch };
  const fields = (Object.keys(patch) as (keyof PopupPatch)[]).filter((key) => JSON.stringify(patch[key]) !== JSON.stringify(current[key]));
  if (!fields.length) return { popup: current, publicKey };
  // Checked when the number changes and when the pop-up goes live.
  if (fields.includes('whatsapp_config_id') || (fields.includes('enabled') && next.enabled)) await assertNumber(tx, ctx.accountId, next.whatsapp_config_id);
  await tx.$executeRaw`UPDATE web_popups SET name=${next.name}, kind=${next.kind}, enabled=${next.enabled}, position=${next.position},
      whatsapp_config_id=${next.whatsapp_config_id}::uuid, content=${JSON.stringify(next.content)}::jsonb, rules=${JSON.stringify(next.rules)}::jsonb,
      message_text=${next.message_text}, reply_text=${next.reply_text}
    WHERE account_id=${ctx.accountId}::uuid AND id=${id}::uuid AND deleted_at IS NULL`;
  await audit(tx, ctx, 'webchat.popup_updated', id, { widget_id: widgetId, fields, enabled: next.enabled });
  return { popup: await getPopup(tx, ctx.accountId, widgetId, id), publicKey };
}

/** Soft delete: the codes stay (a used one counts as used), and no code of it can be claimed any more. */
export async function deletePopup(tx: TenantTransaction, ctx: Actor, widgetId: string, id: string): Promise<{ publicKey: string }> {
  const publicKey = await widgetKey(tx, ctx.accountId, widgetId);
  const count = await tx.$executeRaw`UPDATE web_popups SET deleted_at=now(), enabled=false
    WHERE account_id=${ctx.accountId}::uuid AND web_widget_id=${widgetId}::uuid AND id=${id}::uuid AND deleted_at IS NULL`;
  if (!count) throw new WebchatError('not_found');
  await audit(tx, ctx, 'webchat.popup_deleted', id, { widget_id: widgetId });
  return { publicKey };
}

/** The newest codes of one pop-up (admins only, also in RLS). */
export async function listPopupLeads(tx: TenantTransaction, accountId: string, popupId: string, limit = 50): Promise<PopupLead[]> {
  const rows = await tx.$queryRaw<(Omit<PopupLead, 'created_at'> & { created_at: Date })[]>`
    SELECT created_at, page_path, contact_id::text AS contact_id, typed_phone,
      CASE WHEN duplicate THEN 'duplicate' WHEN claimed_at IS NOT NULL THEN 'claimed' WHEN expires_at <= now() THEN 'expired' ELSE 'waiting' END AS status
    FROM web_popup_codes WHERE account_id=${accountId}::uuid AND popup_id=${popupId}::uuid ORDER BY created_at DESC, id DESC LIMIT ${limit}`;
  return rows.map((row) => ({ ...row, created_at: row.created_at.toISOString() }));
}
