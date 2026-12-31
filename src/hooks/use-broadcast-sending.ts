'use client';

import { useState } from 'react';
import { requestBroadcastCreation, type BroadcastVersionB, type LinkTags, type VariableMapping } from '@/lib/broadcast-create';
import type { AudienceConfig } from '@/lib/broadcast-audience';
import type { SendTime } from '@/lib/broadcasts/local-time-flag';
import type { NumberChoice } from '@/lib/broadcasts/several-numbers-flag';
import type { MissingValueMode } from '@/lib/broadcasts/personalise-flag';
import type { ReplyRouting } from '@/lib/broadcasts/reply-routing-flag';
import type { SavedFallback } from '@/lib/fallback/flag';
import type { MessageTemplate } from '@/types';
import type { CampaignSendExtras } from '@/lib/whatsapp/template-send-params';
export type { AudienceConfig, CustomFieldFilter, CustomFieldOperator } from '@/lib/broadcast-audience';
export type { VariableMapping } from '@/lib/broadcast-create';

interface BroadcastPayload {
  name: string;
  template: MessageTemplate;
  audience: AudienceConfig;
  variables: Record<string, VariableMapping>;
  headerMediaUrl?: string;
  /** ISO time to send later; omitted sends now. */
  scheduledAt?: string;
  /** Destination of a click-tracked link button. */
  trackedUrl?: string;
  /** Link tags for that destination (ie-b). */
  utm?: LinkTags;
  /** Location, offer end and coupon code for templates that need them. */
  sendExtras?: CampaignSendExtras;
  /** The number to send from; omitted uses the workspace default. */
  whatsappConfigId?: string | null;
  /** One id per wizard session, so a retry or double submit returns the campaign already created. */
  clientRequestId?: string;
  /** Quiet hours (workspace time zone); null or omitted sends any time. */
  sendWindow?: { start: number; end: number } | null;
  /** A time where each person is, instead of a send window (backlog 92). */
  sendTime?: SendTime | null;
  /** Several numbers of the sending number's WhatsApp account (backlog 74). */
  numbers?: NumberChoice | null;
  /** Tag contacts whose message fails (v1.3-p). */
  failedTag?: { tagId: string; onlyNotOnWhatsapp?: boolean } | null;
  /** The cost cap in paise (ie-e). */
  costCap?: { capMinor: number } | null;
  /** Who gets the replies, and whether chats stay down until then (backlog 71). */
  replies?: ReplyRouting | null;
  quietUntilReply?: boolean;
  /** Version B of an A/B test (v1.4-l). */
  abTest?: BroadcastVersionB;
  /** People with a missing value: skipped or sent empty (v3.1-a). */
  missingValues?: MissingValueMode;
  /** The CSV column with each person's own header file (v3.1-a). */
  headerMediaColumn?: string;
  /** The backup SMS (v2.3-d). */
  fallback?: SavedFallback;
}

export function useBroadcastSending() {
  const [isProcessing, setIsProcessing] = useState(false);
  async function createAndSendBroadcast(payload: BroadcastPayload): Promise<string> {
    setIsProcessing(true);
    try {
      const id = await requestBroadcastCreation({
        name: payload.name,
        templateId: payload.template.id,
        audience: payload.audience,
        variables: payload.variables,
        headerMediaUrl: payload.headerMediaUrl,
        scheduledAt: payload.scheduledAt,
        trackedUrl: payload.trackedUrl,
        ...(payload.utm ? { utm: payload.utm } : {}),
        ...(payload.sendExtras && Object.keys(payload.sendExtras).length ? { sendExtras: payload.sendExtras } : {}),
        ...(payload.whatsappConfigId ? { whatsappConfigId: payload.whatsappConfigId } : {}),
        ...(payload.clientRequestId ? { clientRequestId: payload.clientRequestId } : {}),
        ...(payload.sendWindow ? { sendWindow: payload.sendWindow } : {}),
        ...(payload.sendTime ? { sendTime: payload.sendTime } : {}),
        ...(payload.numbers ? { numbers: payload.numbers } : {}),
        ...(payload.failedTag ? { failedTag: payload.failedTag } : {}),
        ...(payload.costCap ? { costCap: payload.costCap } : {}),
        ...(payload.replies ? { replies: payload.replies } : {}),
        ...(payload.quietUntilReply ? { quietUntilReply: true } : {}),
        ...(payload.abTest ? { abTest: payload.abTest } : {}),
        ...(payload.missingValues ? { missingValues: payload.missingValues } : {}),
        ...(payload.headerMediaColumn ? { headerMediaColumn: payload.headerMediaColumn } : {}),
        ...(payload.fallback ? { fallback: payload.fallback } : {}),
        ...(payload.template.status === 'PENDING' ? { whenApproved: true } : {}),
      });
      return id;
    } finally {
      setIsProcessing(false);
    }
  }
  return { createAndSendBroadcast, isProcessing };
}
