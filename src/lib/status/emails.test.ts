import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { confirmEmail, incidentEmail } from './emails';
import { readConfirmToken, readUnsubscribeToken } from './tokens';

const to = { id: '44444444-4444-4444-8444-444444444444', email: 'a@example.test', locale: 'en' };
const update = { title: 'Slow {sends} <b>', components: ['whatsapp', 'api'] as ('whatsapp' | 'api')[], impact: 'partial_outage' as const, phase: 'identified' as const,
  body: 'Line one {x}\n<b>Line</b> two' };
beforeEach(() => { vi.stubEnv('APP_URL', 'https://app.example.test'); });
afterEach(() => vi.unstubAllEnvs());

describe('status emails', () => {
  it('quotes staff text exactly and carries both one-click unsubscribe headers', () => {
    const mail = incidentEmail(to, update);
    expect(mail.subject).toBe('Bodhinox Connect status: Cause found: Slow {sends} <b>');
    expect(mail.text).toContain(update.body);
    expect(mail.text).toContain('WhatsApp messages, API and webhooks');
    const link = /^<https:\/\/app\.example\.test\/api\/public\/status\/unsubscribe\?t=([^>]+)>$/.exec(mail.headers!['List-Unsubscribe']);
    expect(readUnsubscribeToken(link![1])).toBe(to.id);
    expect(mail.headers!['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
    expect(mail.text).toContain(`https://app.example.test/status/unsubscribe?t=${link![1]}`);
  });
  it('the confirmation holds nothing the person asking typed, and a working link', () => {
    const mail = confirmEmail(to);
    expect(mail.text).not.toContain(to.email);
    expect(readConfirmToken(/confirm\?t=(\S+)/.exec(mail.text)![1])).toBe(to.id);
  });
  it('renders in every language, and in English for an unknown one', () => {
    vi.stubEnv('APP_EXTRA_LOCALES', 'hi');
    const english = incidentEmail(to, update).text;
    for (const locale of ['es', 'ko', 'pt', 'hi']) {
      for (const mail of [incidentEmail({ ...to, locale }, update), confirmEmail({ ...to, locale })]) {
        expect(mail.subject).not.toMatch(/[\r\n]|StatusEmails|StatusPage/);
        expect(mail.text).not.toMatch(/StatusEmails|StatusPage/);
      }
      expect(incidentEmail({ ...to, locale }, update).text).not.toBe(english);
    }
    expect(incidentEmail({ ...to, locale: 'xx' }, update).text).toBe(english);
  });
});
