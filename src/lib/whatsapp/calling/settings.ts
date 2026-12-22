/**
 * Per-number WhatsApp calling switch (v2.0-a). The Meta settings call is an outbound intent on the
 * whatsapp_call_settings row: the claim ('dispatching', desired_enabled) and its audit row commit before
 * Meta is called; the result is recorded afterwards. An unclear result ('uncertain') is never retried:
 * the admin presses Check (a read, safe to repeat) or flips the switch again.
 * Runs as the signed-in admin through the app role (RLS: admin writes). The access token is decrypted
 * server-side only and never returned; results carry ids, booleans and enums.
 */
import { Prisma } from '@prisma/client';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { getT } from '@/lib/i18n/translate';
import { parseWorkingHours, type WorkingHours } from '@/lib/inbox/working-hours';
import { decrypt } from '../encryption';
import { getPhoneNumberCoexistence, MetaApiError } from '../meta-api';
import { explainMetaError } from '../meta-error-explain';
import { assertNumberConnected, getNumberConfig, isNumberDisconnected } from '../numbers';
import { loadMissedCallTemplate, missedCallTemplateRefusal, templateApproved, type CallHoursMode } from './call-hours';
import { callHoursEnabled, callingOutboundEnabled } from './flag';
import { getCallSettings, metaOutcome, updateCallSettings } from './meta-calls';

export type CallingSyncState = 'idle' | 'dispatching' | 'applied' | 'failed' | 'uncertain';

export interface CallingState {
  enabled: boolean;
  state: CallingSyncState;
  meta_status: 'ENABLED' | 'DISABLED' | null;
  eligible: boolean;
  reason: null | 'coexistence' | 'disconnected';
  last_error_code: number | null;
  last_synced_at: string | null;
  /** v2.0-c: only while outbound calling is on. */
  auto_permission_request?: boolean;
  permission_template_name?: string | null;
  permission_template_language?: string | null;
  /** left-a: only while calling hours are on. */
  call_hours?: { mode: CallHoursMode; week: WorkingHours };
  /** left-a: template_usable = approved, utility and sendable without values right now. */
  missed_call?: {
    enabled: boolean; text: string | null; template_name: string | null; template_language: string | null; template_usable: boolean;
  };
}

/** A claim older than this is no longer "in progress": GET shows it as uncertain and a new change may claim. */
export const DISPATCH_WINDOW_SECONDS = 60;

export class CallingError extends Error {
  constructor(readonly code: string, readonly status: number, message: string) {
    super(message);
    this.name = 'CallingError';
  }
}

export interface CallingMetaClient {
  updateCallSettings: typeof updateCallSettings;
  getCallSettings: typeof getCallSettings;
  getPhoneNumberCoexistence: typeof getPhoneNumberCoexistence;
}
const defaultClient: CallingMetaClient = { updateCallSettings, getCallSettings, getPhoneNumberCoexistence };

type Member = TenantContext & { userId: string };
type SettingsRow = {
  calling_enabled: boolean; sync_state: string; sync_started_at: Date | null; meta_status: string | null;
  last_error_code: number | null; last_synced_at: Date | null;
  auto_permission_request: boolean; permission_template_name: string | null; permission_template_language: string | null;
  call_hours_mode: string; call_hours: Prisma.JsonValue; missed_call_message_enabled: boolean; missed_call_message: string | null;
  missed_call_template_name: string | null; missed_call_template_language: string | null;
};

const t = getT('whatsappNumbers.calling');

/** left-a: the hours and missed-call message part of the state. */
async function callHoursState(
  tx: TenantTransaction, accountId: string, wabaId: string | null, row: SettingsRow | null,
): Promise<Pick<CallingState, 'call_hours' | 'missed_call'>> {
  const name = row?.missed_call_template_name ?? null, language = row?.missed_call_template_language ?? null;
  const template = name && language ? await loadMissedCallTemplate(tx, accountId, name, language) : null;
  return {
    call_hours: { mode: (row?.call_hours_mode ?? 'always') as CallHoursMode, week: parseWorkingHours(row?.call_hours) ?? {} },
    missed_call: {
      enabled: row?.missed_call_message_enabled ?? false, text: row?.missed_call_message ?? null,
      template_name: name, template_language: language,
      template_usable: templateApproved(template) && !missedCallTemplateRefusal(template, wabaId),
    },
  };
}

export async function getCallingState(tx: TenantTransaction, accountId: string, configId: string, now = new Date()): Promise<CallingState> {
  const number = await getNumberConfig(tx, accountId, configId);
  const row: SettingsRow | null = await tx.whatsapp_call_settings.findUnique({
    where: { account_id_whatsapp_config_id: { account_id: accountId, whatsapp_config_id: number.id } },
    select: {
      calling_enabled: true, sync_state: true, sync_started_at: true, meta_status: true, last_error_code: true, last_synced_at: true,
      auto_permission_request: true, permission_template_name: true, permission_template_language: true,
      call_hours_mode: true, call_hours: true, missed_call_message_enabled: true, missed_call_message: true,
      missed_call_template_name: true, missed_call_template_language: true,
    },
  });
  const reason = isNumberDisconnected(number) ? 'disconnected' : number.coexistence_onboarded_at ? 'coexistence' : null;
  let state = (row?.sync_state ?? 'idle') as CallingSyncState;
  if (state === 'dispatching' && (!row?.sync_started_at || now.getTime() - row.sync_started_at.getTime() > DISPATCH_WINDOW_SECONDS * 1000)) {
    state = 'uncertain';
  }
  return {
    enabled: row?.calling_enabled ?? false,
    state,
    meta_status: row?.meta_status === 'ENABLED' || row?.meta_status === 'DISABLED' ? row.meta_status : null,
    eligible: reason === null,
    reason,
    last_error_code: row?.last_error_code ?? null,
    last_synced_at: row?.last_synced_at?.toISOString() ?? null,
    ...(callingOutboundEnabled() ? {
      auto_permission_request: row?.auto_permission_request ?? false,
      permission_template_name: row?.permission_template_name ?? null,
      permission_template_language: row?.permission_template_language ?? null,
    } : {}),
    ...(callHoursEnabled() ? await callHoursState(tx, accountId, number.waba_id, row) : {}),
  };
}

async function audit(tx: TenantTransaction, ctx: Member, action: string, configId: string, enabled: boolean): Promise<void> {
  await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
    VALUES(${ctx.accountId}::uuid,${ctx.userId}::uuid,${action},${configId},${JSON.stringify({ enabled })}::jsonb)`;
}

/** Claim the row for a change; false when another change is still in flight. */
async function claim(tx: TenantTransaction, ctx: Member, configId: string, desired: boolean | null): Promise<boolean> {
  const rows = await tx.$queryRaw<{ ok: number }[]>`
    INSERT INTO whatsapp_call_settings AS s (account_id, whatsapp_config_id, desired_enabled, sync_state, sync_started_at, updated_by)
    VALUES (${ctx.accountId}::uuid, ${configId}::uuid, ${desired}, 'dispatching', now(), ${ctx.userId}::uuid)
    ON CONFLICT (account_id, whatsapp_config_id) DO UPDATE
      SET desired_enabled = EXCLUDED.desired_enabled, sync_state = 'dispatching', sync_started_at = now(),
        updated_by = EXCLUDED.updated_by, updated_at = now()
      WHERE NOT (s.sync_state = 'dispatching' AND s.sync_started_at > now() - interval '60 seconds') -- DISPATCH_WINDOW_SECONDS
    RETURNING 1 AS ok`;
  return rows.length === 1;
}

async function record(ctx: Member, configId: string, fields: Prisma.whatsapp_call_settingsUpdateInput, auditAction?: { action: string; enabled: boolean }) {
  await withTenant(ctx, async (tx) => {
    await tx.whatsapp_call_settings.update({
      where: { account_id_whatsapp_config_id: { account_id: ctx.accountId, whatsapp_config_id: configId } },
      data: { ...fields, updated_at: new Date(), updated_by: ctx.userId },
      select: { account_id: true },
    });
    if (auditAction) await audit(tx, ctx, auditAction.action, configId, auditAction.enabled);
  });
}

function metaCode(error: unknown): number | null {
  return error instanceof MetaApiError ? error.code : null;
}

/** Turn calling on or off for a number. Throws CallingError (or NoNumberError) with the HTTP status to answer. */
export async function setCalling(ctx: Member, configId: string, enabled: boolean, client: CallingMetaClient = defaultClient): Promise<CallingState> {
  const number = await withTenant(ctx, async (tx) => {
    const row = assertNumberConnected(await getNumberConfig(tx, ctx.accountId, configId));
    if (enabled && row.coexistence_onboarded_at) throw new CallingError('calling_coexistence_unsupported', 409, t('errors.coexistence'));
    if (!(await claim(tx, ctx, row.id, enabled))) throw new CallingError('calling_change_in_progress', 409, t('errors.inProgress'));
    await audit(tx, ctx, 'whatsapp.calling.requested', row.id, enabled);
    return { id: row.id, phoneNumberId: row.phone_number_id, accessToken: row.access_token };
  });
  // Committed: the intent is on record before Meta is asked.
  const args = { phoneNumberId: number.phoneNumberId, accessToken: decrypt(number.accessToken) };
  if (enabled) {
    let onApp: boolean;
    try {
      onApp = (await client.getPhoneNumberCoexistence(args)).isOnBizApp;
    } catch (error) {
      console.error('[calling] coexistence check failed', { code: metaCode(error) });
      await record(ctx, number.id, { sync_state: 'failed', last_error_code: metaCode(error) });
      throw new CallingError('calling_check_failed', 502, t('errors.checkFailed'));
    }
    if (onApp) {
      await record(ctx, number.id, { sync_state: 'failed', last_error_code: null });
      throw new CallingError('calling_coexistence_unsupported', 409, t('errors.coexistence'));
    }
  }
  try {
    await client.updateCallSettings({ ...args, status: enabled ? 'ENABLED' : 'DISABLED' });
  } catch (error) {
    const outcome = metaOutcome(error);
    console.error('[calling] settings update failed', { code: metaCode(error), outcome });
    if (outcome === 'refused') {
      await record(ctx, number.id, { sync_state: 'failed', last_error_code: metaCode(error) });
      throw new CallingError('calling_refused', 400, explainMetaError(error, 'calling_settings', { phoneNumberId: number.phoneNumberId }).summary);
    }
    // Unclear: Meta may have applied it. Never re-sent; the admin presses Check.
    await record(ctx, number.id, { sync_state: 'uncertain', last_error_code: null });
    throw new CallingError('calling_uncertain', 502, t('errors.uncertain'));
  }
  await record(ctx, number.id, {
    calling_enabled: enabled, sync_state: 'applied', meta_status: enabled ? 'ENABLED' : 'DISABLED',
    last_synced_at: new Date(), last_error_code: null,
  }, { action: 'whatsapp.calling.updated', enabled });
  return withTenant(ctx, (tx) => getCallingState(tx, ctx.accountId, number.id));
}

/** Read Meta's current setting and record it (a read: safe to repeat). */
export async function recheckCalling(ctx: Member, configId: string, client: CallingMetaClient = defaultClient): Promise<CallingState> {
  const number = await withTenant(ctx, async (tx) => {
    const row = assertNumberConnected(await getNumberConfig(tx, ctx.accountId, configId));
    // Takes the same claim, so a check never races a change that is still in flight.
    if (!(await claim(tx, ctx, row.id, null))) throw new CallingError('calling_change_in_progress', 409, t('errors.inProgress'));
    return { id: row.id, phoneNumberId: row.phone_number_id, accessToken: row.access_token };
  });
  let status: 'ENABLED' | 'DISABLED' | null;
  try {
    status = (await client.getCallSettings({ phoneNumberId: number.phoneNumberId, accessToken: decrypt(number.accessToken) })).status;
  } catch (error) {
    const outcome = metaOutcome(error);
    console.error('[calling] settings read failed', { code: metaCode(error), outcome });
    await record(ctx, number.id, { sync_state: outcome === 'refused' ? 'failed' : 'uncertain', last_error_code: metaCode(error) });
    if (outcome === 'refused') {
      throw new CallingError('calling_refused', 400, explainMetaError(error, 'calling_settings', { phoneNumberId: number.phoneNumberId }).summary);
    }
    throw new CallingError('calling_check_failed', 502, t('errors.checkFailed'));
  }
  if (status === null) {
    // Meta's answer did not say ENABLED or DISABLED: keep what Bodhinox has and leave it for another check.
    console.error('[calling] settings read had no status');
    await record(ctx, number.id, { sync_state: 'uncertain', last_error_code: null });
    throw new CallingError('calling_check_failed', 502, t('errors.checkFailed'));
  }
  const enabled = status === 'ENABLED';
  await record(ctx, number.id, {
    calling_enabled: enabled, sync_state: 'applied', meta_status: status, last_synced_at: new Date(), last_error_code: null,
  }, { action: 'whatsapp.calling.rechecked', enabled });
  return withTenant(ctx, (tx) => getCallingState(tx, ctx.accountId, number.id));
}
