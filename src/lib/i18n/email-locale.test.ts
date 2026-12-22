import { afterEach, describe, expect, it, vi } from 'vitest';
import { getLocaleT, staffEmailLocale } from './email-locale';
import { verificationEmail, deliveryTestEmail, newDeviceEmail } from '@/lib/auth/email-content';
import { buildDigestEmails, type DigestEntry } from '@/lib/notifications/digest';
import { billingEmailKey, groupByLocale, noticeText } from '@/lib/billing/billing-notify';

afterEach(() => vi.unstubAllEnvs());

describe('staff email language', () => {
  it('uses the member’s own language first', () => {
    expect(staffEmailLocale('ko', 'pt')).toBe('ko');
  });

  it('falls back to the workspace default', () => {
    expect(staffEmailLocale(null, 'pt')).toBe('pt');
    expect(staffEmailLocale('xx', 'es')).toBe('es');
  });

  it('then to English (the deployment default when unset)', () => {
    vi.stubEnv('NEXT_PUBLIC_APP_LOCALE', '');
    expect(staffEmailLocale(null, null)).toBe('en');
    expect(staffEmailLocale(undefined, 'fr')).toBe('en');
  });

  it('then to the deployment default when one is set', () => {
    vi.stubEnv('NEXT_PUBLIC_APP_LOCALE', 'es');
    expect(staffEmailLocale(null, null)).toBe('es');
  });

  it('translates from every catalogue, whatever the build locale', () => {
    expect(getLocaleT('en', 'AuthEmails')('resetSubject')).toBe('Reset your Bodhinox password');
    expect(getLocaleT('es', 'AuthEmails')('resetSubject')).not.toBe('Reset your Bodhinox password');
    expect(getLocaleT('ko', 'AuthEmails')('verifySubject')).toBe('Bodhinox 이메일 인증');
    expect(getLocaleT('pt', 'AuthEmails')('verifySubject')).toBe('Verifique seu e-mail do Bodhinox');
  });
});

describe('an extra language', () => {
  it('shows English, never a key path, for what it does not translate', () => {
    expect(getLocaleT('hi', 'Pwa')('shortcutInbox')).toBe('इनबॉक्स');
    expect(getLocaleT('hi', 'AuthEmails')('resetSubject')).toBe('अपना Bodhinox पासवर्ड रीसेट करें');
    expect(getLocaleT('hi', 'AiHolding')('default')).toBe(getLocaleT('en', 'AiHolding')('default'));
    expect([getLocaleT('de', 'Pwa')('shortcutInbox'), getLocaleT('fr', 'Pwa')('shortcutInbox'), getLocaleT('zh', 'Pwa')('shortcutInbox')])
      .toEqual(['Posteingang', 'Boîte de réception', '收件箱']);
    for (const code of ['de', 'fr', 'zh', 'ar'] as const) expect(getLocaleT(code, 'AuthEmails')('resetSubject'), code).toBe('Reset your Bodhinox password');
  });

  it('speaks Arabic for what ar.json translates', () => {
    expect(getLocaleT('ar', 'Notifications')('title')).toBe('الإشعارات');
    expect(getLocaleT('ar', 'Inbox')('bubble.info.retrySent', { count: 3 })).toMatch(/[\u0600-\u06ff]/);
  });

  it('writes the phone-app warning in Hindi with its label and days', () => {
    const t = getLocaleT('hi', 'whatsappNumbers.phoneAppInactivity');
    const mail = `${t('emailSubject', { label: 'Shop', days: 12, daysLeft: 2 })} ${t('emailBody', { label: 'Shop', days: 12, daysLeft: 2 })}`;
    expect(mail).toMatch(/[\u0900-\u097f]/);
    for (const value of ['Shop', '12', '2 दिन']) expect(mail).toContain(value);
    expect(mail).not.toMatch(/[{}]|whatsappNumbers/);
  });

  it('writes Telugu, and English for a daily-screens language that lacks the key', () => {
    const subject = getLocaleT('te', 'AuthEmails')('resetSubject');
    expect(subject).toMatch(/[\u0c00-\u0c7f]/);
    expect(subject).toContain('Bodhinox');
    expect(getLocaleT('mr', 'AuthEmails')('resetSubject')).toBe('Reset your Bodhinox password');
  });

  it.each(['mr', 'bn'] as const)('writes numbers and dates in Latin digits in %s', (code) => {
    const text = getLocaleT(code, 'Inbox')('bubble.info.retrySent', { count: 12 });
    expect(text).toMatch(/[\u0900-\u09ff]/);
    expect(text).toContain('12');
    expect(noticeText('trial_ending', { plan: 'Pro', date: '2026-12-22T10:00:00Z' }, code).body).not.toMatch(/[\u0966-\u096f\u09e6-\u09ef]/);
    const mail = newDeviceEmail({ userAgent: null, at: new Date('2026-12-22T10:30:00Z'), ip: null, country: 'IN', workspace: 'Shop' }, 'https://x.test/b', code);
    expect(mail.text).toContain('2026');
    expect(mail.text).not.toMatch(/[\u0966-\u096f\u09e6-\u09ef]/);
  });

  it('is used for emails only while the switch lists it', () => {
    vi.stubEnv('APP_EXTRA_LOCALES', '');
    expect(staffEmailLocale('hi', 'pt')).toBe('pt');
    vi.stubEnv('APP_EXTRA_LOCALES', 'hi');
    expect(staffEmailLocale('hi', 'pt')).toBe('hi');
  });
});

describe('emails to staff', () => {
  it('writes account emails in the given language, and the build language without one', () => {
    expect(verificationEmail('verify', 'https://x.test/l', 'pt').subject).toBe('Verifique seu e-mail do Bodhinox');
    expect(verificationEmail('verify', 'https://x.test/l').subject).toBe('Verify your Bodhinox email');
    expect(deliveryTestEmail('ko').subject).toBe(getLocaleT('ko', 'AuthEmails')('deliveryTestSubject'));
  });

  it('writes each member’s digest in their language, else the workspace’s', () => {
    const now = new Date('2026-11-19T10:00:00Z');
    const entry = (user_id: string, language: string | null, workspace_language: string | null): DigestEntry => ({
      id: `e-${user_id}`, user_id, title: 'Assigned', link: null, created_at: now, address: `${user_id}@x.test`,
      read: false, wants_email: true, language, workspace_language,
    });
    const emails = buildDigestEmails([entry('a', 'es', 'pt'), entry('b', null, 'pt'), entry('c', null, null)],
      { origin: 'https://app.x.test', now });
    const subject = (user: string) => emails.find((e) => e.userId === user)!.subject;
    expect(subject('a')).toBe(getLocaleT('es', 'AuthEmails.digest')('subject', { count: 1 }));
    expect(subject('b')).toBe(getLocaleT('pt', 'AuthEmails.digest')('subject', { count: 1 }));
    expect(subject('c')).toBe('1 new notification in Bodhinox');
  });

  it('writes billing emails in the workspace language', () => {
    expect(noticeText('activated', { plan: 'Pro' }, 'es').title).toBe('Suscripción activa: Pro');
    expect(noticeText('activated', { plan: 'Pro' }).title).toBe(getLocaleT('en', 'Billing.notices')('activated.title', { plan: 'Pro' }));
  });

  it('offers the payment-method extension in trial notices only when it applies', () => {
    expect(noticeText('trial_ended', { plan: 'Growth', days: 14 }, 'en').body).toMatch(/extend your free trial to 14 days/);
    expect(noticeText('trial_ending', { plan: 'Growth', days: 14 }, 'es').body).toMatch(/14 días/);
    expect(noticeText('trial_ended', { plan: 'Growth' }, 'en').body).not.toMatch(/extend/);
    expect(noticeText('activated', { plan: 'Growth', days: 14 }, 'en').body).not.toMatch(/extend/);
  });

  it('sends billing emails to admins in each one’s language, workspace language first, one address once', () => {
    const groups = groupByLocale([
      { email: 'ko@x.test', locale: 'ko' },
      { email: 'pt1@x.test', locale: 'pt' },
      { email: 'not an address', locale: 'pt' },
      { email: 'PT1@x.test', locale: 'ko' },
      { email: 'pt2@x.test', locale: 'pt' },
    ], 'pt');
    expect(groups).toEqual([{ locale: 'pt', to: ['pt1@x.test', 'pt2@x.test'] }, { locale: 'ko', to: ['ko@x.test'] }]);
  });

  it('keeps the original outbound key for the workspace language so a queued job is never re-sent', () => {
    expect(billingEmailKey('n1', 'pt', 'pt')).toBe('billing-email:n1');
    expect(billingEmailKey('n1', 'ko', 'pt')).toBe('billing-email:n1:ko');
  });
});
