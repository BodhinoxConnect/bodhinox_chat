// v2.2-f website pop-ups, the visitor side (server only, worker client): which pop-ups a page gets, and the single-use code
// behind "Get it on WhatsApp". Making a code stores one row and answers a wa.me address; it sends nothing. The number comes
// from the pop-up, never from the request. Nothing here logs.
import { randomInt } from 'node:crypto';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { waMeDigits, waMeLink } from '@/lib/whatsapp/chat-link';
import { parseInternationalPhone } from '@/lib/whatsapp/phone-utils';
import { MAX_POPUPS_PER_WIDGET, POPUP_CODE_TTL_HOURS, PUBLIC_POPUPS_MAX } from './config';
import { parsePopupRow, POPUP_CODE_ALPHABET, popupCodeMessage, type WebPopup } from './popups';

const CODE_TRIES = 5;
const PATH_MAX = 300;

export function newPopupCode(): string {
  let code = '';
  for (let i = 0; i < 8; i++) code += POPUP_CODE_ALPHABET[randomInt(POPUP_CODE_ALPHABET.length)];
  return code;
}

type LiveRow = Record<string, unknown> & { phone: string | null };

/** The widget's enabled pop-ups whose WhatsApp number is still there, in order, with the number's digits; at most PUBLIC_POPUPS_MAX. */
async function livePopups(tx: TenantTransaction, accountId: string, widgetId: string, popupId: string | null = null): Promise<{ popup: WebPopup; digits: string }[]> {
  const rows = await tx.$queryRaw<LiveRow[]>`
    SELECT p.id::text AS id, p.name, p.kind, p.enabled, p.position, p.whatsapp_config_id::text AS whatsapp_config_id, p.content, p.rules,
      p.message_text, p.reply_text, w.display_phone_number AS phone
    FROM web_popups p JOIN web_widgets g ON g.account_id=p.account_id AND g.id=p.web_widget_id AND g.enabled AND g.deleted_at IS NULL
      JOIN whatsapp_config w ON w.account_id=p.account_id AND w.id=p.whatsapp_config_id AND NOT (w.status='disconnected' AND w.access_token='')
    WHERE p.account_id=${accountId}::uuid AND p.web_widget_id=${widgetId}::uuid AND p.enabled AND p.deleted_at IS NULL
      AND (${popupId}::uuid IS NULL OR p.id=${popupId}::uuid)
    ORDER BY p.position, p.created_at, p.id LIMIT ${MAX_POPUPS_PER_WIDGET}`;
  return rows.flatMap((row) => {
    const digits = waMeDigits(row.phone);
    return digits ? [{ popup: parsePopupRow(row), digits }] : [];
  }).slice(0, PUBLIC_POPUPS_MAX);
}

/** Whether a page of this widget may get a pop-up (read with the widget's gate). */
export async function widgetHasPopups(tx: TenantTransaction, accountId: string, widgetId: string): Promise<boolean> {
  return (await livePopups(tx, accountId, widgetId)).length > 0;
}

const TTL_MS = 15_000;
const CACHE_MAX = 5_000;
const cache = new Map<string, { value: WebPopup[]; expiresAt: number }>();

/** An admin saved a pop-up of this widget, so this process's next read is fresh. */
export function forgetPublicPopups(widgetId: string): void {
  cache.delete(widgetId);
}

/** Test helper: forget every cached list. */
export function clearPublicPopupsCache(): void {
  cache.clear();
}

/** The pop-ups a page of this widget may get; cached 15 s per process, like the widget's gate. */
export async function loadPublicPopups(gate: { accountId: string; widgetId: string }, now: number = Date.now()): Promise<WebPopup[]> {
  const hit = cache.get(gate.widgetId);
  if (hit && hit.expiresAt > now) return hit.value;
  const value = (await withTenant({ accountId: gate.accountId, role: 'owner' },
    (tx) => livePopups(tx, gate.accountId, gate.widgetId), getWorkerPrisma())).map((row) => row.popup);
  if (cache.size >= CACHE_MAX) {
    for (const [id, entry] of cache) if (entry.expiresAt <= now) cache.delete(id);
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value as string);
  }
  cache.set(gate.widgetId, { value, expiresAt: now + TTL_MS });
  return value;
}

/** The page's path only, at most 300 characters; null for anything else. */
export function cleanPath(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const path = value.split(/[?#]/)[0].slice(0, PATH_MAX);
  return path.startsWith('/') && !/[\u0000-\u001f\u007f\ud800-\udfff]/u.test(path) ? path : null;
}

/** A typed number as '+<digits>', or null: it is optional, so one that is not valid is dropped. */
export function cleanTypedPhone(value: unknown): string | null {
  const digits = typeof value === 'string' && value.length <= 40 ? parseInternationalPhone(value) : null;
  return digits && /^[1-9]\d{7,14}$/.test(digits) ? `+${digits}` : null;
}

/**
 * One code for one click: the address WhatsApp opens with the pop-up's text and the code, or null when the pop-up is
 * switched off, deleted, of another widget or without a usable number. `limitWidget` runs before the row is written and throws
 * to refuse it.
 */
export function mintPopupCode(input: {
  accountId: string; widgetId: string; popupId: string; path: unknown; typedPhone: unknown; limitWidget: () => Promise<void>;
}): Promise<string | null> {
  const { accountId, widgetId, popupId } = input;
  return withTenant({ accountId, role: 'owner' }, async (tx) => {
    const [live] = await livePopups(tx, accountId, widgetId, popupId);
    if (!live) return null;
    await input.limitWidget();
    const phone = live.popup.content.collect_phone ? cleanTypedPhone(input.typedPhone) : null;
    for (let i = 0; i < CODE_TRIES; i++) {
      const code = newPopupCode();
      const count = await tx.$executeRaw`INSERT INTO web_popup_codes(account_id, popup_id, whatsapp_config_id, code, typed_phone, page_path, expires_at)
        VALUES(${accountId}::uuid, ${popupId}::uuid, ${live.popup.whatsapp_config_id}::uuid, ${code}, ${phone}, ${cleanPath(input.path)}, now() + make_interval(hours => ${POPUP_CODE_TTL_HOURS}::int))
        ON CONFLICT (account_id, code) DO NOTHING`;
      if (count) return waMeLink(live.digits, popupCodeMessage(live.popup.message_text, code));
    }
    throw new Error('No free pop-up code');
  }, getWorkerPrisma());
}

/** Retention (data.retention_sweep, per workspace): codes nobody claimed, `days` after they expired. One batch; claimed ones stay. */
export function sweepPopupCodes(tx: TenantTransaction, accountId: string, days: number, batchSize: number): Promise<number> {
  return tx.$executeRaw`DELETE FROM web_popup_codes WHERE id IN (
    SELECT id FROM web_popup_codes WHERE account_id=${accountId}::uuid AND claimed_at IS NULL
      AND expires_at < now() - make_interval(days => ${days}::int) LIMIT ${batchSize})`;
}
