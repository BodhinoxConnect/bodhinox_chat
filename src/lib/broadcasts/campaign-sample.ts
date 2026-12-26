import { buildSendComponents } from '@/lib/whatsapp/template-send-builder';
import { campaignVariableKeys, mergeCampaignCards, splitFrozenParams, type CampaignSendExtras } from '@/lib/whatsapp/template-send-params';
import type { SendProducts } from '@/lib/whatsapp/product-templates';
import type { MessageTemplate } from '@/types';
import { trackedButtonIndex } from './tracking';
import { SAMPLE_ONE_TIME_CODE } from '@/lib/flows/one-time-code-config';

/**
 * Build one recipient's message with placeholder values; throws when the template needs something the campaign
 * does not carry. Header media, body count and buttons are the same for everyone, so one sample validates a campaign.
 * Used when a campaign is created and again when an approval releases one (awaiting-template).
 */
export function assertCampaignSample(template: MessageTemplate, extras: Omit<CampaignSendExtras, 'products'> & { products?: SendProducts }, headerMediaUrl?: string): void {
  const split = splitFrozenParams(template, campaignVariableKeys(template).map(() => 'x'));
  const tracked = trackedButtonIndex(template);
  const { oneTimeCode, ...fixed } = extras;
  buildSendComponents(template, {
    ...fixed, ...(oneTimeCode ? { couponCode: SAMPLE_ONE_TIME_CODE } : {}), ...split, cards: mergeCampaignCards(split.cards, extras.cards),
    ...(headerMediaUrl ? { headerMediaUrl } : {}),
    ...(tracked >= 0 ? { buttonParams: { [tracked]: 'x' } } : {}),
  });
}
