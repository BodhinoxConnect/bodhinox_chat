import { describe, expect, it } from 'vitest';
import en from '../../../messages/en.json';
import { campaignFunnel } from './broadcast-display';

const counts = (over: Partial<Record<'total_recipients' | 'sent_count' | 'delivered_count' | 'read_count' | 'replied_count' | 'failed_count', number>> = {}) => ({
  total_recipients: 200, sent_count: 100, delivered_count: 90, read_count: 45, replied_count: 9, failed_count: 20, ...over,
});

describe('campaignFunnel', () => {
  it('lists sent, delivered, read, replied and failed in that order', () => {
    expect(campaignFunnel(counts()).map((s) => s.key)).toEqual(['sent', 'delivered', 'read', 'replied', 'failed']);
  });

  it('has no reply step for Instagram and SMS, whose replies are not counted', () => {
    expect(campaignFunnel({ ...counts(), channel: 'instagram' }).map((s) => s.key)).toEqual(['sent', 'delivered', 'read', 'failed']);
    expect(campaignFunnel({ ...counts(), channel: 'whatsapp' })).toEqual(campaignFunnel(counts()));
  });

  it('ends an SMS campaign with who was not sent it, and has no read step: an SMS has no read receipt', () => {
    const steps = campaignFunnel({ ...counts(), channel: 'sms' });
    expect(steps.map((s) => s.key)).toEqual(['sent', 'delivered', 'failed', 'notReceived']);
    expect(steps.at(-1)).toEqual({ key: 'notReceived', value: 100, percent: 50 });
    // Only "sent" is known: 10 of the 100 sent have no delivery report, and the tile must not say anything about them.
    expect(en.Broadcasts.detail.stats.notReceived).toBe('Not sent');
    expect(en.Campaigns.sendControls.segmentResults.received).toBe('Sent');
  });

  it('shows sent and failed as a share of recipients, the rest as a share of sent (D10)', () => {
    const byKey = Object.fromEntries(campaignFunnel(counts()).map((s) => [s.key, s]));
    expect(byKey.sent).toEqual({ key: 'sent', value: 100, percent: 50 });
    expect(byKey.delivered.percent).toBe(90);
    expect(byKey.read.percent).toBe(45);
    expect(byKey.replied.percent).toBe(9);
    expect(byKey.failed).toEqual({ key: 'failed', value: 20, percent: 10 });
  });

  it('shows 0% instead of dividing by zero before anything is sent', () => {
    const steps = campaignFunnel(counts({ total_recipients: 0, sent_count: 0, delivered_count: 0, read_count: 0, replied_count: 0, failed_count: 0 }));
    expect(steps.every((s) => s.percent === 0 && s.value === 0)).toBe(true);
  });

  it('caps a percentage at 100 when late receipts outrun the sent counter', () => {
    const byKey = Object.fromEntries(campaignFunnel(counts({ sent_count: 10, delivered_count: 12 })).map((s) => [s.key, s]));
    expect(byKey.delivered.percent).toBe(100);
    expect(byKey.delivered.value).toBe(12);
  });

  it('treats missing counters as zero', () => {
    const steps = campaignFunnel({} as never);
    expect(steps.map((s) => s.value)).toEqual([0, 0, 0, 0, 0]);
  });
});
