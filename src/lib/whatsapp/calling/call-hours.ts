/**
 * Calling hours of one WhatsApp number and the settings of its missed-call message (left-a): the pure rules and the
 * reads. Writing them is in call-hours-settings.ts.
 *
 * Mode 'always' (default) rings at any time, 'workspace' follows the workspace working hours, 'custom' is the number's
 * own week in the same shape. Both weeks use the workspace time zone and lib/inbox/working-hours decides: a week with
 * no open day, or one that cannot be read, counts as open, so the call rings as before.
 */
import type { TenantTransaction } from '@/lib/db/tenant';
import { readInboxSettings } from '@/lib/inbox/inbox-settings';
import { isWithinWorkingHours, parseWorkingHours, type WorkingHours } from '@/lib/inbox/working-hours';
import type { MessageTemplate } from '@/types';
import { templateSendNeeds, templateSendRefusal } from '../template-send-params';

export const CALL_HOURS_MODES = ['always', 'workspace', 'custom'] as const;
export type CallHoursMode = (typeof CALL_HOURS_MODES)[number];

export interface CallHoursConfig {
  mode: CallHoursMode;
  /** The number's own week ('custom' only). */
  week: WorkingHours;
  timezone: string;
  workspaceHours: WorkingHours;
}

export const MISSED_CALL_TEXT_MAX = 1024;
// The same shapes as the call permission template (permissions.ts) and the check in 20270311100000.
const TEMPLATE_NAME = /^[a-z0-9_]{1,512}$/;
const TEMPLATE_LANGUAGE = /^[a-z]{2,3}(_[A-Z]{2})?$/;

export type CallHoursErrorCode = 'invalid_hours' | 'invalid_template' | 'missed_call_empty';

export class CallHoursError extends Error {
  readonly status = 400;
  constructor(readonly code: CallHoursErrorCode) {
    super(code);
    this.name = 'CallHoursError';
  }
}

/** Whether a call at `at` may ring. */
export function callOpenAt(config: CallHoursConfig, at: Date): boolean {
  if (config.mode === 'always') return true;
  return isWithinWorkingHours({
    timezone: config.timezone, working_hours: config.mode === 'custom' ? config.week : config.workspaceHours,
  }, at);
}

/** The number's hours, or null when it takes calls at any time. */
export async function loadCallHours(tx: TenantTransaction, accountId: string, configId: string): Promise<CallHoursConfig | null> {
  const [row] = await tx.$queryRaw<{ mode: string; week: unknown }[]>`
    SELECT call_hours_mode AS mode, call_hours AS week FROM whatsapp_call_settings
    WHERE account_id = ${accountId}::uuid AND whatsapp_config_id = ${configId}::uuid`;
  if (!row || (row.mode !== 'workspace' && row.mode !== 'custom')) return null;
  const inbox = await readInboxSettings(tx, accountId);
  return { mode: row.mode, week: parseWorkingHours(row.week) ?? {}, timezone: inbox.timezone, workspaceHours: inbox.working_hours };
}

export interface CallHoursInput {
  mode: CallHoursMode;
  week: unknown;
  missed_call: { enabled: boolean; text: string | null; template_name: string | null; template_language: string | null };
}

export interface CallHoursValues {
  mode: CallHoursMode;
  /** Set only for 'custom'. */
  week: WorkingHours | null;
  enabled: boolean;
  text: string | null;
  templateName: string | null;
  templateLanguage: string | null;
}

/** Checks a request's settings. Throws CallHoursError naming what is wrong. */
export function parseCallHoursInput(input: CallHoursInput): CallHoursValues {
  const week = input.mode === 'custom' ? parseWorkingHours(input.week) : null;
  // parseWorkingHours drops days without a range.
  if (input.mode === 'custom' && (!week || Object.keys(week).length === 0)) throw new CallHoursError('invalid_hours');
  const text = input.missed_call.text?.trim() || null;
  const templateName = input.missed_call.template_name?.trim() || null;
  const templateLanguage = input.missed_call.template_language?.trim() || null;
  if ((templateName === null) !== (templateLanguage === null)
    || (templateName && !TEMPLATE_NAME.test(templateName))
    || (templateLanguage && !TEMPLATE_LANGUAGE.test(templateLanguage))) throw new CallHoursError('invalid_template');
  if ((text && text.length > MISSED_CALL_TEXT_MAX) || (input.missed_call.enabled && !text && !templateName)) {
    throw new CallHoursError('missed_call_empty');
  }
  return { mode: input.mode, week, enabled: input.missed_call.enabled, text, templateName, templateLanguage };
}

export type MissedCallTemplate = Pick<MessageTemplate, 'body_text' | 'header_type' | 'header_content' | 'buttons' | 'template_kind' | 'cards' | 'lto'>
  & { name: string; language: string | null; status: string | null; category: string | null; waba_id: string | null };

/** The workspace's template by name and language, or null (app or worker role). */
export async function loadMissedCallTemplate(
  tx: TenantTransaction, accountId: string, name: string, language: string,
): Promise<MissedCallTemplate | null> {
  const [row] = await tx.$queryRaw<MissedCallTemplate[]>`
    SELECT name, language, status, category, body_text, header_type, header_content, buttons, template_kind, cards, lto, waba_id
    FROM message_templates WHERE account_id = ${accountId}::uuid AND name = ${name} AND lower(language) = lower(${language})
    ORDER BY (upper(coalesce(status, '')) = 'APPROVED') DESC LIMIT 1`;
  return row ?? null;
}

/**
 * Why a template cannot be the missed-call message, or null: it must be a UTILITY template of the number's own
 * WhatsApp account that needs no value at send time. Approval is checked apart (templateApproved).
 */
export function missedCallTemplateRefusal(
  template: MissedCallTemplate | null, numberWabaId: string | null = null,
): 'missing' | 'category' | 'account' | 'needs_values' | null {
  if (!template) return 'missing';
  if ((template.category ?? '').toUpperCase() !== 'UTILITY') return 'category';
  if (template.waba_id && numberWabaId && template.waba_id !== numberWabaId) return 'account';
  if (templateSendRefusal(template, 'automation')) return 'needs_values';
  const needs = templateSendNeeds(template);
  return needs.kind !== 'standard' || needs.bodyVars.length > 0 || needs.headerVarCount > 0 || needs.urlButtons.length > 0
    || needs.couponButtons.length > 0 || needs.location || needs.authCode ? 'needs_values' : null;
}

export const templateApproved = (template: MissedCallTemplate | null): boolean => (template?.status ?? '').toUpperCase() === 'APPROVED';
