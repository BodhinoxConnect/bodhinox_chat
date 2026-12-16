import { describe, expect, it } from 'vitest';

import { noticeText } from './billing-notify';

const DEVANAGARI = /[\u0900-\u097f]/;

describe('billing notices in Hindi (v1.1-o)', () => {
  it('keeps the plan, dates and numbers of the notice', () => {
    const values = { plan: 'Growth', date: '2026-12-20T06:00:00Z', number: 'BDX/2026-27/7' };
    const trial = noticeText('trial_ending', values, 'hi');
    expect(trial.title).toMatch(DEVANAGARI);
    expect(trial.body).toMatch(DEVANAGARI);
    expect(trial.title).toContain('Growth');
    expect(trial.title).toContain('20');
    expect(noticeText('trial_ending', { ...values, days: 14 }, 'hi').body).toContain('14');
    expect(noticeText('invoice_issued', values, 'hi').title).toBe('इनवॉइस BDX/2026-27/7');
  });

  it('has no key path or unfilled value in any notice, and leaves English as it was', () => {
    const values = { plan: 'Growth', date: '2026-12-20T06:00:00Z', number: '₹4,999.00 INR', days: 14 };
    for (const notice of ['activated', 'payment_failed', 'grace_started', 'grace_ending', 'suspended', 'recovered', 'cancelled', 'invoice_issued', 'usage_warning', 'usage_reached', 'trial_ending', 'trial_ended'] as const) {
      const { title, body } = noticeText(notice, values, 'hi');
      expect(title + body, notice).not.toMatch(/[{}]|Billing\.|notices\./);
      expect(body, notice).toMatch(DEVANAGARI);
    }
    expect(noticeText('usage_reached', values, 'hi').body).toContain('₹4,999.00 INR');
    expect(noticeText('activated', values, 'en')).toEqual({ title: 'Subscription active: Growth', body: 'Your Growth plan is now active.' });
  });
});
