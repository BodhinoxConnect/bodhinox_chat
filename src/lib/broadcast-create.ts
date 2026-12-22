import { authFetch } from '@/lib/auth/client';
import type { AudienceConfig } from '@/lib/broadcast-audience';
import type { CampaignSendExtras } from '@/lib/whatsapp/template-send-params';

export type VariableMapping = { type: 'static' | 'field' | 'custom_field' | 'csv_column'; value: string };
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
  /** Tag contacts whose message fails (v1.3-p). */
  failedTag?: { tagId: string; onlyNotOnWhatsapp?: boolean } | null;
  /** Pause the campaign before its estimated cost passes this many paise (ie-e). */
  costCap?: { capMinor: number } | null;
  /** The template is still in review: send once Meta approves it. */
  whenApproved?: boolean;
  /** Version B of an A/B test (v1.4-l): half of the people get it instead. */
  abTest?: BroadcastVersionB;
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
  if (!response.ok) throw new Error(result.error || 'Could not create broadcast');
  if (typeof result.id !== 'string') throw new Error('Campaign creation returned no identifier');
  return result.id;
}
