import { describe, expect, it } from 'vitest';
import { CAMPAIGN_OUTCOMES, campaignOpKey } from '@/lib/audience/outcomes';
import { campaignOps, campaignOutcomes, offersAudienceTools, offersRfm, segmentFields, spendToMinor, withSaved } from './segment-builder-dialog';

describe('segment builder fields', () => {
  it('offer for an SMS campaign only the results an SMS can have', () => {
    const campaigns = [{ id: 'a', channel: 'sms' }, { id: 'b', channel: 'instagram' }];
    expect(campaignOutcomes(campaigns, 'a')).toEqual(['received', 'delivered', 'failed', 'not_received']);
    expect(campaignOutcomes(campaigns, 'b')).toContain('read');
    expect(campaignOutcomes(undefined, 'a')).toContain('read');
    // A saved payment group (backlog 347) stays a choice for a WhatsApp campaign, never for an SMS one.
    expect(campaignOutcomes(campaigns, 'b', 'did_not_buy')).toContain('did_not_buy');
    expect(campaignOutcomes(campaigns, 'a', 'did_not_buy')).not.toContain('did_not_buy');
  });
  it('say for an SMS campaign who was sent it: whether it arrived is not known', () => {
    expect((['received', 'delivered', 'failed', 'not_received'] as const).map((op) => campaignOpKey('sms', op)))
      .toEqual(['campaignOpsSms.received', 'campaignOps.delivered', 'campaignOps.failed', 'campaignOpsSms.not_received']);
    expect(campaignOpKey('whatsapp', 'received')).toBe('campaignOps.received');
    expect(campaignOpKey(undefined, 'not_received')).toBe('campaignOps.not_received');
  });
  it('offer "Consent on record" only while the v1.1-i switch is on, and change nothing else', () => {
    expect(segmentFields(false)).not.toContain('consent');
    expect(segmentFields(true)).toContain('consent');
    expect(segmentFields(true).filter((f) => f !== 'consent')).toEqual(segmentFields(false));
  });
  it('offer "Chat link" only while the v1.3-j build switch is on, or for a segment that has it', () => {
    expect(segmentFields(true)).not.toContain('chat_link');
    expect(segmentFields(true, true).filter((f) => f !== 'chat_link')).toEqual(segmentFields(true));
    expect(segmentFields(true, true)).toContain('chat_link');
  });
  it('offer "Best customers" only when the v1.4-i groups are on, or for a segment that has it', () => {
    expect(segmentFields(false, false)).not.toContain('shop_rfm');
    expect(segmentFields(false, false, false)).not.toContain('shop_rfm');
    expect(segmentFields(false, false, true)).toEqual([...segmentFields(false, false), 'shop_rfm']);
    const using = { filter: { conditions: [{ field: 'shop_rfm' as const, op: 'in_any' as const, groups: ['lost' as const] }] } };
    const other = { filter: { conditions: [{ field: 'blocked' as const, op: 'is' as const, value: true }] } };
    expect([offersRfm(false, null), offersRfm(false, other), offersRfm(false, using), offersRfm(true, null)]).toEqual([false, false, true, true]);
  });
  it('offer "WhatsApp form" (backlog 180) only where a condition uses it', () => {
    expect(segmentFields(true, true, true, true)).not.toContain('form_status');
    expect(segmentFields(false, false, false, false, true)).toContain('form_status');
  });
  it('offer the campaign button and form answer (v3.1-b) only when the audience tools are on, or for a segment that has one', () => {
    const added = ['campaign_button', 'form_answer'];
    expect(segmentFields(false, false, false).filter((f) => added.includes(f))).toEqual([]);
    expect(segmentFields(false, false, false, true).filter((f) => added.includes(f))).toEqual(added);
    expect(segmentFields(false, false, false, true).filter((f) => !added.includes(f))).toEqual(segmentFields(false, false, false));
    const using = { filter: { conditions: [{ field: 'campaign_button' as const, broadcastId: 'b', button: 'Yes', op: 'tapped' as const }] } };
    const other = { filter: { conditions: [{ field: 'blocked' as const, op: 'is' as const, value: true }] } };
    expect([offersAudienceTools(false, null), offersAudienceTools(false, other), offersAudienceTools(false, using), offersAudienceTools(true, null)])
      .toEqual([false, false, true, true]);
  });
  it('keep the payment group (backlog 347) of a saved segment, and offer none otherwise', () => {
    expect(campaignOps('read')).toEqual([...CAMPAIGN_OUTCOMES]);
    expect(campaignOps('did_not_buy')).toEqual([...CAMPAIGN_OUTCOMES, 'did_not_buy']);
  });
  it('keep a saved choice the server no longer lists', () => {
    const options = [{ value: 'a', label: 'A' }];
    expect(withSaved(options, 'a', 'gone')).toBe(options);
    expect(withSaved(options, '', 'gone')).toBe(options);
    expect(withSaved(options, 'b', 'gone')).toEqual([...options, { value: 'b', label: 'gone' }]);
  });
  it("save shop spend in the shop currency's smallest unit", () => {
    expect(['1250.50', '19.99', '1000', '', '-5'].map((v) => spendToMinor(v, 'INR'))).toEqual([125050, 1999, 100000, 0, 0]);
    expect([spendToMinor('5000', 'JPY'), spendToMinor('1.234', 'KWD')]).toEqual([5000, 1234]);
  });
});
