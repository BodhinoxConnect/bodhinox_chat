import { afterAll, describe, expect, it, vi } from 'vitest';
import en from '../../../messages/en.json';
import es from '../../../messages/es.json';
import ko from '../../../messages/ko.json';
import pt from '../../../messages/pt.json';

const ORIGINAL_LOCALE = process.env.NEXT_PUBLIC_APP_LOCALE;
const LINK = 'https://app.example.test/auth/callback?token=abc&purpose=verify';

/** Loads the email content against one build locale's catalogue, as next.config's @app-messages alias does. */
async function loadFor(locale: string, messages: unknown) {
  vi.resetModules();
  process.env.NEXT_PUBLIC_APP_LOCALE = locale;
  vi.doMock('@app-messages', () => ({ default: messages }));
  return import('./email-content');
}

afterAll(() => {
  vi.doUnmock('@app-messages');
  vi.resetModules();
  if (ORIGINAL_LOCALE === undefined) delete process.env.NEXT_PUBLIC_APP_LOCALE;
  else process.env.NEXT_PUBLIC_APP_LOCALE = ORIGINAL_LOCALE;
});

describe('account emails', () => {
  it('keep the English wording by default', async () => {
    const mail = await loadFor('en', en);
    expect(mail.verificationEmail('verify', LINK)).toEqual({
      subject: 'Verify your Bodhinox email',
      text: `Verify your email: ${LINK}\nThis link expires in 24 hours. If you did not request it, ignore this message.`,
    });
    expect(mail.verificationEmail('reset', LINK).subject).toBe('Reset your Bodhinox password');
    expect(mail.existingAccountEmail('https://app.example.test/login').text).toBe(
      'Someone tried to create a Bodhinox account with this email, but one already exists.\n' +
        'Sign in: https://app.example.test/login\n' +
        'Forgot your password? Use "Forgot password" on the sign-in page. If this was not you, ignore this message.'
    );
  });

  it('fall back to English for an unknown locale', async () => {
    const mail = await loadFor('xx', en);
    expect(mail.emailChangeConfirmEmail(LINK).subject).toBe('Confirm your new Bodhinox email');
  });

  it.each([
    ['es', es, 'Verifica tu correo de Bodhinox', 'Restablece tu contraseña de Bodhinox'],
    ['pt', pt, 'Verifique seu e-mail do Bodhinox', 'Redefina sua senha do Bodhinox'],
    ['ko', ko, 'Bodhinox 이메일 인증', 'Bodhinox 비밀번호 재설정'],
  ] as const)('use the %s catalogue on a %s build', async (locale, messages, verify, reset) => {
    const mail = await loadFor(locale, messages);
    const verification = mail.verificationEmail('verify', LINK);
    expect(verification.subject).toBe(verify);
    expect(verification.text).toContain(LINK);
    expect(mail.verificationEmail('reset', LINK).subject).toBe(reset);
    const join = 'https://app.example.test/join/tok';
    const existing = mail.existingAccountEmail('https://app.example.test/login', join);
    expect(existing.subject).not.toBe('You already have a Bodhinox account');
    expect(existing.text).toContain('https://app.example.test/login');
    expect(existing.text).toContain(join);
    const notice = mail.emailChangeNoticeEmail('new@example.test');
    expect(notice.text).toContain('new@example.test');
    expect(notice.subject).not.toBe('Bodhinox email change requested');
    expect(mail.deliveryTestEmail().subject).not.toBe('Bodhinox Connect email verification delivery test');
  });

  it('are written in Hindi for a Hindi reader, with every link and value (v1.1-o)', async () => {
    const mail = await loadFor('en', en);
    vi.stubEnv('APP_EXTRA_LOCALES', 'hi');
    const join = 'https://app.example.test/join/tok';
    const emails = [
      [mail.verificationEmail('verify', LINK, 'hi'), [LINK]],
      [mail.verificationEmail('reset', LINK, 'hi'), [LINK]],
      [mail.existingAccountEmail('https://app.example.test/login', join, 'hi'), ['https://app.example.test/login', join]],
      [mail.emailChangeConfirmEmail(LINK, 'hi'), [LINK]],
      [mail.emailChangeNoticeEmail('new@example.test', 'hi'), ['new@example.test']],
      [mail.workspaceReadyEmail('Acme', LINK, 'hi'), ['Acme', LINK]],
      [mail.deliveryTestEmail('hi'), []],
    ] as const;
    for (const [{ subject, text }, values] of emails) {
      expect(subject).toMatch(/[\u0900-\u097f]/);
      expect(text).toMatch(/[\u0900-\u097f]/);
      for (const value of values) expect(text).toContain(value);
      expect(subject + text).not.toMatch(/[{}]|AuthEmails/);
    }
    vi.unstubAllEnvs();
  });

  it('the new-device emails carry the sign-in details and their links, in every language (v1.4-p)', async () => {
    const mail = await loadFor('en', en);
    vi.stubEnv('APP_EXTRA_LOCALES', 'hi,de,fr,zh,ar');
    const details = {
      userAgent: 'Mozilla/5.0 (Windows NT 10.0) <b>payload</b> Chrome/130.0 Safari/537.36', at: new Date('2026-12-17T09:05:00Z'),
      ip: '203.0.113.9', country: 'IN', workspace: 'Acme {team}',
    };
    const approve = 'https://app.example.test/auth/callback?token=ok&purpose=device_approve';
    const block = 'https://app.example.test/auth/callback?token=no&purpose=device_block';
    const english = mail.newDeviceEmail(details, block).text;
    expect(english).toContain('Device: Chrome · Windows\nTime: Dec 17, 2026, 9:05 AM UTC\nIP address: 203.0.113.9\nCountry: India\nWorkspace: Acme {team}\n');
    for (const locale of ['en', 'es', 'ko', 'pt', 'hi', 'de', 'fr', 'zh', 'ar'] as const) {
      const alert = mail.newDeviceEmail(details, block, locale), ask = mail.approveDeviceEmail(details, approve, block, locale);
      expect(ask.text).toContain(approve);
      for (const { subject, text } of [alert, ask]) {
        for (const value of ['Chrome · Windows', '203.0.113.9', 'Acme {team}', block]) expect(text).toContain(value);
        expect(subject + text).not.toMatch(/AuthEmails|payload|\{(?!team)/);
      }
      if (locale !== 'en') expect(alert.subject).not.toBe(mail.newDeviceEmail(details, block, 'en').subject);
    }
    const bare = mail.newDeviceEmail({ userAgent: null, at: details.at, ip: null, country: null, workspace: '' }, block, 'en').text;
    expect(bare.match(/: Unknown$/gm)).toHaveLength(4);
    vi.unstubAllEnvs();
  });
  it('writes the sign-in code (v1.4-q) in every language, never in the subject', async () => {
    const mail = await loadFor('en', en);
    for (const locale of ['en', 'es', 'ko', 'pt', 'hi', 'de', 'fr', 'zh', 'ar'] as const) {
      const { subject, text } = mail.mfaCodeEmail('042917', locale);
      expect(text).toContain('042917');
      expect(subject).not.toContain('042917');
      expect(subject + text).not.toMatch(/AuthEmails|[{}]/);
      if (locale !== 'en') expect(subject).not.toBe(mail.mfaCodeEmail('042917', 'en').subject);
    }
  });
});
