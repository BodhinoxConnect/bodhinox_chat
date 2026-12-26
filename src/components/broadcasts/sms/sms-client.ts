'use client';

// v2.3-b: what the SMS campaign screens share: the two calls, the plain text of every refusal code, and the words for a campaign's results.
import { useTranslations } from 'next-intl';

import { useSmsErrorText } from '@/components/settings/sms/sms-client';
import { authFetch } from '@/lib/auth/client';
import type { AudienceConfig } from '@/lib/broadcast-audience';
import type { VariableMapping } from '@/lib/broadcast-create';
import type { SmsAudienceCount } from '@/lib/broadcasts/sms';
import { SMS_RECIPIENT_TEXT } from '@/lib/broadcasts/sms-recipient';
import type { SmsReasonCode } from '@/lib/sms/types';
import { UNCERTAIN_SEND_MESSAGE } from '@/lib/whatsapp/send-refusal-codes';

/** What fills a template variable; the stop link is each person's own. */
export type SmsMapping = VariableMapping | { type: 'stop_link' };
export type SmsMappings = Record<string, SmsMapping>;

/** `code` picks the sentence; `detail` is the server's own text. */
export class SmsCampaignError extends Error {
  constructor(readonly code: string, readonly detail = '') { super(code); this.name = 'SmsCampaignError'; }
}
/** Answers whose status says it all; their own codes have no sentence. */
const STATUS_CODES: Record<number, string> = { 402: 'plan_limit', 403: 'forbidden', 413: 'too_large', 429: 'too_many' };

async function post<T>(path: string, body: unknown): Promise<T> {
  const res = await authFetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    .catch(() => { throw new SmsCampaignError('no_answer'); });
  const json = (await res.json().catch(() => null)) as (T & { error?: unknown; code?: unknown }) | null;
  if (res.ok && json) return json;
  const code = STATUS_CODES[res.status] ?? (typeof json?.code === 'string' ? json.code : 'generic');
  throw new SmsCampaignError(code, typeof json?.error === 'string' ? json.error : '');
}

const csvColumnsOf = (variables: SmsMappings) => new Set(Object.values(variables).flatMap((m) => (m.type === 'csv_column' ? [m.value] : [])));

/** Only the audience fields the server accepts, and only the CSV columns a variable uses. */
export function smsAudience(a: AudienceConfig, variables: SmsMappings = {}) {
  const used = csvColumnsOf(variables);
  return {
    type: a.type, tagIds: a.tagIds, customField: a.customField, excludeTagIds: a.excludeTagIds, segmentId: a.segmentId, listId: a.listId,
    ...(a.skipRecentDays ? { skipRecentDays: a.skipRecentDays } : {}),
    ...(a.type === 'csv' ? {
      csvContacts: a.csvContacts?.map(({ phone, name, values }) => ({ phone, ...(name ? { name } : {}),
        ...(used.size ? { values: Object.fromEntries(Object.entries(values ?? {}).filter(([column]) => used.has(column))) } : {}) })),
      ...(a.allowDuplicates ? { allowDuplicates: true } : {}),
      consentConfirmed: a.consentConfirmed === true,
    } : {}),
  };
}

/** The mappings as the server takes them: no blank fallback. */
export const sentSmsMappings = (variables: SmsMappings): SmsMappings => Object.fromEntries(Object.entries(variables).map(([name, m]) => {
  if (m.type === 'stop_link') return [name, m];
  const { fallback, ...rest } = m;
  return [name, m.type !== 'static' && fallback?.trim() ? { ...rest, fallback: fallback.trim() } : rest];
}));

export const estimateSms = (templateId: string, audience: AudienceConfig, variables?: SmsMappings) =>
  post<SmsAudienceCount>('/api/broadcasts/sms/estimate', { templateId, audience: smsAudience(audience, variables), ...(variables ? { variables: sentSmsMappings(variables) } : {}) });

export interface SmsCampaignInput {
  name: string; templateId: string; audience: AudienceConfig; variables: SmsMappings; optOutInText?: boolean;
  scheduledAt?: string; sendWindow?: { start: number; end: number } | null; clientRequestId: string;
}
export const createSmsCampaign = ({ audience, variables, ...input }: SmsCampaignInput) =>
  post<{ id: string; recipients: number }>('/api/broadcasts/sms', { ...input, audience: smsAudience(audience, variables), variables: sentSmsMappings(variables) });

/** The plain text of a refusal; codes about a value have theirs in Settings > SMS. */
export function useSmsCampaignErrorText(): (error: unknown) => string {
  const t = useTranslations('Campaigns.sms.errors');
  const smsText = useSmsErrorText();
  return (error) => {
    const { code, detail } = error instanceof SmsCampaignError ? error : { code: 'generic', detail: '' };
    return t.has(code) ? t(code, { detail }) : smsText(code);
  };
}
/** Refusals that are repaired in Settings > SMS. */
export const FIXED_IN_SETTINGS: readonly string[] = ['sms_not_connected', 'sms_template_not_found', 'sms_template_archived', 'sms_template_untested', 'sms_stop_link_host'];
export const SMS_SETTINGS_PATH = '/settings?tab=sms';

const PAUSE_KEYS = ['token_invalid', 'payment_issue', 'template_unavailable', 'template_changed'] as const;
/** Campaigns.sms.pauseReason: 'other' when nothing is stored, as after a member's pause. */
export const smsPauseKey = (reason: string | null | undefined): (typeof PAUSE_KEYS)[number] | 'other' => PAUSE_KEYS.find((key) => key === reason) ?? 'other';

const REASON_OF_TEXT = new Map<string, SmsReasonCode>([
  ...Object.entries(SMS_RECIPIENT_TEXT).map(([code, text]) => [text, code as SmsReasonCode] as const), [UNCERTAIN_SEND_MESSAGE, 'outcome_unknown'],
]);
/** Why a person did not get the SMS, as a Sms.reasons key; null for a text without a code. */
export const smsRecipientReason = (text: string | null | undefined): SmsReasonCode | null => (text ? REASON_OF_TEXT.get(text) ?? null : null);

/** "Add segment" on the campaign page. "Not received" is left out: on its own it also means everybody who was never in the campaign. */
export const SMS_SEGMENT_RESULTS = ['received', 'delivered', 'failed'] as const;
export type SmsSegmentResult = (typeof SMS_SEGMENT_RESULTS)[number];

/** "<campaign> – <result>"; a taken name gets " (2)", " (3)"… up to five tries, as for WhatsApp campaigns. */
export async function createSmsResultSegment(campaign: { id: string; name: string }, result: SmsSegmentResult, label: string): Promise<{ id: string; name: string }> {
  const filter = { conditions: [{ field: 'campaign', broadcastId: campaign.id, op: result }] };
  for (let attempt = 1; ; attempt++) {
    const end = ` – ${label}${attempt > 1 ? ` (${attempt})` : ''}`;
    try {
      return (await post<{ segment: { id: string; name: string } }>('/api/segments', { name: `${campaign.name.trim().slice(0, 100 - end.length)}${end}`, filter })).segment;
    } catch (error) {
      if (!(error instanceof SmsCampaignError)) throw error;
      if (attempt >= 5 || !/already exists/.test(error.detail)) throw new Error(error.detail);
    }
  }
}
