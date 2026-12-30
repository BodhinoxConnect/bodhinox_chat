/**
 * Admin changes to a workspace's WhatsApp numbers: rename and (soft) disconnect.
 * Every function takes a tenant transaction (withTenant), so RLS limits it to
 * that workspace and to the caller's role; accountId is also filtered
 * explicitly. Nothing here returns token columns; only an admin disconnect
 * reads the number's own token, to make its Meta exit calls before clearing it.
 */
import type { TenantTransaction } from '@/lib/db/tenant';
import { waitsOnSql } from '@/lib/broadcasts/several-numbers';
import { getT } from '@/lib/i18n/translate';
import type { AccountIssue } from './account-issue';
import { decrypt } from './encryption';
import { deregisterPhoneNumber, MetaApiError, unsubscribeWabaFromApp } from './meta-api';
import { listNumbers, type NumberCoexistence, type SetupProgress, type WhatsAppNumber } from './numbers';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const DISPLAY_NAME_MAX = 200;

/** A number as the browser receives it: WhatsAppNumber with ISO dates. */
export type WhatsAppNumberDto = Omit<
  WhatsAppNumber,
  'health_checked_at' | 'connected_at' | 'created_at' | 'removed' | 'account_issue' | 'setup_checklist_dismissed_at' | 'needs_reconnect' | 'coexistence'
> & {
  /** Meta refused the number's token: show "Reconnect needed" and the Facebook reconnect button. */
  needs_reconnect: boolean;
  /** Disconnected by an admin: listed for history, cannot send until reconnected. */
  removed: boolean;
  /** A problem Meta reported for the number's WABA (Meta enum values only). */
  account_issue?: AccountIssue | null;
  /** Also used in the WhatsApp Business app (coexistence): contacts and history sync state. */
  coexistence?: NumberCoexistence | null;
  health_checked_at: string | null;
  connected_at: string | null;
  created_at: string | null;
  /** GET /api/whatsapp/numbers only: the caller may work on this number (per-channel team access). */
  accessible?: boolean;
  /** GET /api/whatsapp/numbers only, for a number whose finish-setup checklist is showing. */
  setup?: SetupProgress | null;
  /** GET /api/whatsapp/numbers only: the caller may open the number's WhatsApp username (A06, WHATSAPP_USERNAME_ENABLED). */
  username?: boolean;
};

const iso = (value: Date | null) => (value ? value.toISOString() : null);

/** Copies only the allow-listed fields, so a wider row can never leak a token. */
export function toNumberDto(n: WhatsAppNumber): WhatsAppNumberDto {
  return {
    id: n.id,
    phone_number_id: n.phone_number_id,
    waba_id: n.waba_id,
    display_name: n.display_name,
    display_phone_number: n.display_phone_number ?? null,
    status: n.status,
    is_default: n.is_default,
    quality_rating: n.quality_rating,
    messaging_limit_tier: n.messaging_limit_tier,
    name_status: n.name_status,
    health_checked_at: iso(n.health_checked_at),
    connected_at: iso(n.connected_at),
    created_at: iso(n.created_at),
    removed: n.removed ?? false,
    account_issue: n.account_issue ?? null,
    needs_reconnect: n.needs_reconnect ?? false,
    payment_method_status: n.payment_method_status ?? null,
    business_verification_status: n.business_verification_status ?? null,
    account_review_status: n.account_review_status ?? null,
    onboarded_via: n.onboarded_via ?? null,
    coexistence: n.coexistence ?? null,
  };
}

/** Hides a number's finish-setup checklist. False when the number is not this workspace's. */
export async function dismissSetupChecklist(tx: TenantTransaction, accountId: string, configId: string, now = new Date()): Promise<boolean> {
  if (!UUID.test(configId)) return false;
  const { count } = await tx.whatsapp_config.updateMany({
    where: { account_id: accountId, id: configId, setup_checklist_dismissed_at: null },
    data: { setup_checklist_dismissed_at: now },
  });
  if (count > 0) return true;
  return (await tx.whatsapp_config.count({ where: { account_id: accountId, id: configId } })) > 0;
}

/** Sets or clears (null / blank) a number's label. False when the number is not this workspace's. */
export async function renameNumber(
  tx: TenantTransaction,
  accountId: string,
  configId: string,
  displayName: string | null
): Promise<boolean> {
  if (!UUID.test(configId)) return false;
  const name = displayName?.trim() ? displayName.trim().slice(0, DISPLAY_NAME_MAX) : null;
  const { count } = await tx.whatsapp_config.updateMany({
    where: { account_id: accountId, id: configId },
    data: { display_name: name },
  });
  return count === 1;
}

export interface DisconnectResult {
  /** The number that became the default, when the removed one was the default. */
  newDefaultId: string | null;
  /** Live flows that triggered only on this number, moved back to draft. */
  pausedFlows: number;
  /**
   * Campaigns still scheduled or sending on this number, and open API
   * campaigns. They are held, not cancelled and not moved: nothing sends
   * from them until this number is reconnected.
   */
  heldCampaigns: { id: string; name: string; status: string }[];
  /** DELETE /{waba_id}/subscribed_apps, best effort, before the token is cleared. */
  metaUnsubscribe: MetaExitOutcome;
  /** POST /{phone_number_id}/deregister; null unless the admin asked to release the number. */
  metaRelease: MetaExitOutcome | null;
}

/**
 * What happened to one Meta exit call. Only Meta's numeric error code is kept,
 * never its message. Skip reasons: not_requested (Meta removed us, or not an
 * admin disconnect: the token is dead or not ours to use), no_token (already
 * disconnected), token_unreadable, no_waba, other_numbers (another number of
 * this workspace still uses the WABA).
 */
export type MetaExitOutcome =
  | { outcome: 'done' }
  | { outcome: 'failed'; meta_code: number | null }
  | { outcome: 'skipped'; reason: 'not_requested' | 'no_token' | 'token_unreadable' | 'no_waba' | 'other_numbers' };

/** An admin's disconnect: tell Meta we are leaving. Absent for Meta-side removals. */
export interface AdminExit {
  /** Also release (deregister) the number in Meta; the admin confirmed it explicitly. */
  release?: boolean;
  /** Test seam for the two Meta calls. */
  meta?: { unsubscribe: typeof unsubscribeWabaFromApp; deregister: typeof deregisterPhoneNumber };
}

const skipped = (reason: Extract<MetaExitOutcome, { outcome: 'skipped' }>['reason']): MetaExitOutcome => ({ outcome: 'skipped', reason });

async function metaCall(call: () => Promise<void>): Promise<MetaExitOutcome> {
  try {
    await call();
    return { outcome: 'done' };
  } catch (error) {
    // Best effort: the disconnect goes ahead. No message or token is logged.
    return { outcome: 'failed', meta_code: error instanceof MetaApiError ? error.code : null };
  }
}

/** The admin-exit Meta calls, with the token read before it was cleared. Never throws. */
async function tellMeta(
  exit: AdminExit,
  own: { phone_number_id: string; waba_id: string | null; access_token: string } | null,
  othersOnWaba: boolean
): Promise<{ metaUnsubscribe: MetaExitOutcome; metaRelease: MetaExitOutcome | null }> {
  const meta = exit.meta ?? { unsubscribe: unsubscribeWabaFromApp, deregister: deregisterPhoneNumber };
  let accessToken: string | null = null;
  let noToken = skipped('no_token');
  if (own?.access_token) {
    try {
      accessToken = decrypt(own.access_token);
    } catch {
      noToken = skipped('token_unreadable');
    }
  }
  const token = accessToken;
  if (!own || !token) return { metaUnsubscribe: noToken, metaRelease: exit.release ? noToken : null };
  const metaRelease = exit.release
    ? await metaCall(() => meta.deregister({ phoneNumberId: own.phone_number_id, accessToken: token }))
    : null;
  const wabaId = own.waba_id;
  const metaUnsubscribe = !wabaId
    ? skipped('no_waba')
    : othersOnWaba
      ? skipped('other_numbers')
      : await metaCall(() => meta.unsubscribe({ wabaId, accessToken: token }));
  return { metaUnsubscribe, metaRelease };
}

/** Why a campaign is held when its number is disconnected (audit metadata). */
export const NUMBER_DISCONNECTED_REASON = 'whatsapp_number_disconnected';

/**
 * Disconnects one number, in the caller's single transaction. The row is never
 * deleted: deleting it would set its conversations, campaigns and flows to "no
 * number", which collides with the one-unnumbered-conversation-per-contact
 * index and silently re-routes them to the default. Instead:
 * - The row becomes status 'disconnected' and its access token is cleared, so
 *   nothing can send from it. Conversations, campaigns and flows keep pointing
 *   at it; every send path refuses a disconnected number rather than falling
 *   back to another one.
 * - Live flows that triggered only on it are moved to draft (drafts untouched).
 * - Campaigns still scheduled or sending on it, and open API campaigns, are
 *   held: their status is unchanged, each is recorded in audit_logs with the
 *   reason, and their sends are refused until the number is reconnected.
 * - When it was the default, the oldest remaining connected number becomes the
 *   default (reported). With none left, the workspace has no default.
 * Reconnecting the same phone_number_id (manual connect or Embedded Signup)
 * updates this row in place and revives it. Running it again on a
 * disconnected number is harmless. Null when the number is not this
 * workspace's.
 *
 * With `exit` (an admin's disconnect, never a Meta-side removal) the number's
 * stored token is used once more before it is cleared, best effort (a failure
 * never blocks the disconnect; the outcome is in the audit row):
 * - exit.release: POST /{phone_number_id}/deregister, only when asked.
 * - DELETE /{waba_id}/subscribed_apps when no other number of this workspace
 *   still uses the WABA (one WABA belongs to one workspace).
 * The token is read before it is cleared; the calls run after the update
 * succeeded (so RLS has confirmed the caller may disconnect it) and before
 * commit, with the workspace's numbers locked, so a concurrent disconnect of
 * another number on the WABA cannot make both skip (or both call). A brand-new
 * number connected on the same WABA in that instant is not locked; Embedded
 * Signup subscribes the WABA again on connect (subscribed_apps_at).
 */
export async function disconnectNumber(
  tx: TenantTransaction,
  accountId: string,
  configId: string,
  actorUserId: string | null = null,
  exit?: AdminExit
): Promise<DisconnectResult | null> {
  if (!UUID.test(configId)) return null;
  // Lock the workspace's numbers (same order as setDefaultNumber) so a
  // concurrent default switch or disconnect serialises behind this one.
  const locked = await tx.$queryRaw<{ id: string; is_default: boolean; waba_id: string | null; removed: boolean }[]>`
    SELECT id, is_default, waba_id, (status='disconnected' AND access_token='') AS removed FROM whatsapp_config
    WHERE account_id=${accountId}::uuid ORDER BY id FOR UPDATE`;
  const target = locked.find((row) => row.id === configId);
  if (!target) return null;

  // The number's own Meta ids and token, read before the token is cleared below.
  const own = exit
    ? (await tx.$queryRaw<{ phone_number_id: string; waba_id: string | null; access_token: string }[]>`
        SELECT phone_number_id, waba_id, access_token FROM whatsapp_config
        WHERE account_id=${accountId}::uuid AND id=${configId}::uuid`)[0] ?? null
    : null;

  const paused = await tx.flows.updateMany({
    where: { account_id: accountId, whatsapp_config_id: configId, status: 'active' },
    data: { status: 'draft' },
  });
  const held = await tx.$queryRaw<{ id: string; name: string; status: string }[]>`
    SELECT id::text AS id, name, status FROM broadcasts
    WHERE account_id=${accountId}::uuid AND ${waitsOnSql([configId])}
      AND (status IN ('scheduled','sending') OR (kind='api' AND status<>'cancelled'))
    ORDER BY created_at, id`;
  for (const campaign of held) {
    // Raw insert: the app role may write audit rows but not read them back.
    await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
      VALUES(${accountId}::uuid,${actorUserId}::uuid,'broadcast.held',${campaign.id},
        ${JSON.stringify({ reason: NUMBER_DISCONNECTED_REASON, whatsapp_config_id: configId, status: campaign.status })}::jsonb)`;
  }

  // Not the default any more first: the one-default index allows one at a time.
  const updated = await tx.whatsapp_config.updateMany({
    where: { account_id: accountId, id: configId },
    data: {
      status: 'disconnected',
      access_token: '',
      is_default: false,
      connected_at: null,
      health_error: null,
      health_error_at: null,
    },
  });
  if (updated.count !== 1) return null;

  // Only now that this caller may disconnect it (RLS let the update through) is Meta told.
  const { metaUnsubscribe, metaRelease } = exit
    ? await tellMeta(exit, own, locked.some((row) => row.id !== configId && !row.removed && row.waba_id === own?.waba_id))
    : { metaUnsubscribe: skipped('not_requested'), metaRelease: null };
  // Whatever Meta answered, the next connect must not trust the old state: Embedded Signup
  // subscribes the WABA again when subscribed_apps_at is empty and registers the number
  // again when registered_at is empty (both calls are idempotent in Meta).
  if (metaUnsubscribe.outcome !== 'skipped' && own?.waba_id) {
    await tx.$executeRaw`UPDATE whatsapp_config SET subscribed_apps_at=NULL
      WHERE account_id=${accountId}::uuid AND waba_id=${own.waba_id}`;
  }
  if (metaRelease && metaRelease.outcome !== 'skipped') {
    await tx.whatsapp_config.updateMany({ where: { account_id: accountId, id: configId }, data: { registered_at: null } });
  }

  let newDefaultId: string | null = null;
  if (target.is_default) {
    // The oldest remaining connected number; one whose registration failed
    // (status 'disconnected' with a token) only when no connected one is left.
    const next = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM whatsapp_config
      WHERE account_id=${accountId}::uuid AND id<>${configId}::uuid AND NOT (status='disconnected' AND access_token='')
      ORDER BY (status='connected') DESC, created_at ASC NULLS LAST, id ASC LIMIT 1`;
    if (next[0]) {
      await tx.whatsapp_config.updateMany({ where: { account_id: accountId, id: next[0].id }, data: { is_default: true } });
      newDefaultId = next[0].id;
    }
  }
  await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
    VALUES(${accountId}::uuid,${actorUserId}::uuid,'whatsapp_number.disconnected',${configId},
      ${JSON.stringify({
        new_default_id: newDefaultId, paused_flows: paused.count, held_campaigns: held.length,
        meta_unsubscribe: metaUnsubscribe, ...(metaRelease ? { meta_release: metaRelease } : {}),
      })}::jsonb)`;
  return { newDefaultId, pausedFlows: paused.count, heldCampaigns: held, metaUnsubscribe, metaRelease };
}

export interface DisconnectReport {
  result: DisconnectResult;
  newDefault: WhatsAppNumber | null;
  /** No connected number is left to be the default. */
  noDefaultLeft: boolean;
}

/** disconnectNumber plus what the caller reports back, in the same transaction. */
export async function disconnectAndReport(
  tx: TenantTransaction,
  accountId: string,
  configId: string,
  actorUserId: string | null,
  exit?: AdminExit
): Promise<DisconnectReport | null> {
  const result = await disconnectNumber(tx, accountId, configId, actorUserId, exit);
  if (!result) return null;
  const numbers = await listNumbers(tx, accountId);
  return {
    result,
    newDefault: result.newDefaultId ? numbers.find((n) => n.id === result.newDefaultId) ?? null : null,
    noDefaultLeft: !numbers.some((n) => n.is_default),
  };
}

/** The response body both disconnect routes answer: what changed, in words too. */
export function disconnectResponse({ result, newDefault, noDefaultLeft }: DisconnectReport) {
  const t = getT('whatsappNumbers');
  const message = [
    t('api.disconnectedSummary'),
    newDefault ? t('api.newDefault', { name: newDefault.display_name?.trim() || newDefault.phone_number_id }) : null,
    noDefaultLeft ? t('api.noDefaultLeft') : null,
    result.pausedFlows > 0 ? t('api.flowsDrafted', { count: result.pausedFlows }) : null,
    result.heldCampaigns.length > 0 ? t('api.campaignsHeld', { count: result.heldCampaigns.length }) : null,
    result.metaRelease?.outcome === 'done' ? t('api.released') : null,
    result.metaRelease && result.metaRelease.outcome !== 'done' ? t('api.releaseFailed') : null,
  ].filter(Boolean).join(' ');
  return {
    deleted: false,
    disconnected: true,
    new_default_id: result.newDefaultId,
    new_default: newDefault ? toNumberDto(newDefault) : null,
    no_default_left: noDefaultLeft,
    paused_flows: result.pausedFlows,
    held_campaigns: result.heldCampaigns,
    /** Only when the admin asked to release the number: whether Meta deregistered it. */
    released: result.metaRelease ? result.metaRelease.outcome === 'done' : null,
    message,
  };
}
