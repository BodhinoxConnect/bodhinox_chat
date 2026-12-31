import { authFetch } from '@/lib/auth/client';
import type { AudienceConfig } from '@/lib/broadcast-audience';
import type { SendTime } from '@/lib/broadcasts/local-time-flag';
import type { NumberChoice } from '@/lib/broadcasts/several-numbers-flag';
import type { MissingValueMode } from '@/lib/broadcasts/personalise-flag';
import type { ReplyRouting } from '@/lib/broadcasts/reply-routing-flag';
import type { SavedFallback } from '@/lib/fallback/flag';
import type { CampaignSendExtras } from '@/lib/whatsapp/template-send-params';

export type VariableMapping = {
  type: 'static' | 'field' | 'custom_field' | 'csv_column'; value: string;
  /** Used when a person has no value (v3.1-a); never on a static text. */
  fallback?: string;
};
/** The mappings as the server takes them: no blank fallback, and none at all while fallback texts are off. */
export function sentMappings(variables: Record<string, VariableMapping>, fallbackEnabled: boolean): Record<string, VariableMapping> {
  return Object.fromEntries(Object.entries(variables).map(([key, { fallback, ...mapping }]) =>
    [key, fallbackEnabled && mapping.type !== 'static' && fallback?.trim() ? { ...mapping, fallback } : mapping]));
}
/** percent 10 to 50, waitHours 1 to 72; lib/broadcasts/create-campaign checks them. */
export interface AbHoldoutChoice { percent: number; metric: 'read' | 'click' | 'reply'; waitHours: number }
/** Link tags added to the tracked link when someone clicks (ie-b). */
export interface LinkTags { source?: string; medium?: string; campaign?: string }
export interface BroadcastVersionB {
  templateId: string;
  variables: Record<string, VariableMapping>;
  headerMediaUrl?: string;
  sendExtras?: CampaignSendExtras;
  /** Hold back a share and send those people the better version (v1.4-m). */
  holdout?: AbHoldoutChoice;
}
export interface BroadcastCreationInput {
  name: string;
  templateId: string;
  audience: AudienceConfig;
  variables: Record<string, VariableMapping>;
  headerMediaUrl?: string;
  scheduledAt?: string;
  trackedUrl?: string;
  utm?: LinkTags;
  /** Location, offer end and coupon code, the same for every recipient. */
  sendExtras?: CampaignSendExtras;
  /** The number to send from; the server uses the workspace default when omitted. */
  whatsappConfigId?: string | null;
  /** One id per wizard session; the server returns the campaign already created for a repeat. */
  clientRequestId?: string;
  /** Quiet hours: minutes after midnight in the workspace time zone; omitted sends any time. */
  sendWindow?: { start: number; end: number } | null;
  /** A time where each person is, instead of a send window (backlog 92). */
  sendTime?: SendTime | null;
  /** Several numbers of the sending number's WhatsApp account (backlog 74). */
  numbers?: NumberChoice | null;
  /** Tag contacts whose message fails (v1.3-p). */
  failedTag?: { tagId: string; onlyNotOnWhatsapp?: boolean } | null;
  /** Pause the campaign before its estimated cost passes this many paise (ie-e). */
  costCap?: { capMinor: number } | null;
  /** Who gets the replies, and whether chats stay down until then (backlog 71). */
  replies?: ReplyRouting | null;
  quietUntilReply?: boolean;
  /** The template is still in review: send once Meta approves it. */
  whenApproved?: boolean;
  /** Version B of an A/B test (v1.4-l): half of the people get it instead. */
  abTest?: BroadcastVersionB;
  /** People with a missing value and no fallback text (v3.1-a); omitted, the server decides. */
  missingValues?: MissingValueMode;
  /** The CSV column with each person's own header picture or file (v3.1-a). */
  headerMediaColumn?: string;
  /** The backup SMS (v2.3-d). */
  fallback?: SavedFallback;
}

export async function requestBroadcastCreation(input: BroadcastCreationInput, send: typeof authFetch = authFetch): Promise<string> {
  const response = await send('/api/broadcasts/create', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...input,
      headerMediaUrl: input.headerMediaUrl?.trim() || undefined,
      ...(input.abTest ? { abTest: { ...input.abTest, headerMediaUrl: input.abTest.headerMediaUrl?.trim() || undefined } } : {}),
    }),
  });
  const result = await response.json().catch(() => ({}));
  // The reason code, when there is one, lets the wizard show a translated message.
  // `field`: only a refused backup SMS names one (v2.3-d); the wizard shows it there.
  if (!response.ok) throw Object.assign(new Error(result.error || 'Could not create broadcast'), { code: result.code, field: result.field });
  if (typeof result.id !== 'string') throw new Error('Campaign creation returned no identifier');
  return result.id;
}
