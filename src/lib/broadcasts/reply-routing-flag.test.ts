import { expect, it } from 'vitest';
import { broadcastMessagePayload, broadcastOrigin, isQuietCampaignMessage } from './message-origin';
import { campaignReplyRoutingEnabled } from './reply-routing-flag';

it('is on only for exactly "true"', () => {
  expect(campaignReplyRoutingEnabled({ CAMPAIGN_REPLY_ROUTING_ENABLED: 'true' })).toBe(true);
  for (const value of [undefined, '', 'TRUE', '1', ' true', 'false']) expect(campaignReplyRoutingEnabled({ CAMPAIGN_REPLY_ROUTING_ENABLED: value })).toBe(false);
});

it('marks only a campaign message as one that leaves its chat where it is', () => {
  const quiet = broadcastMessagePayload('b1', 'Offer', true);
  expect(isQuietCampaignMessage(quiet)).toBe(true);
  expect(broadcastOrigin(quiet)).toEqual({ id: 'b1', name: 'Offer' });
  for (const payload of [broadcastMessagePayload('b1', 'Offer'), { quiet: true }, null, 'x']) expect(isQuietCampaignMessage(payload)).toBe(false);
});
