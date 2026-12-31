import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ fetch: vi.fn(), mail: vi.fn(), limit: vi.fn() }));
vi.mock('@/lib/webhooks/safe-fetch', () => ({ safeFetch: h.fetch }));
vi.mock('./email', () => ({ sendAuthEmail: h.mail }));
vi.mock('./service', () => ({ enforceAuthRateLimit: h.limit }));
import { alertSmsCodeLimit, sendSmsCode } from './sms-otp';

const PHONE = '919800000001', CODE = '493817', KEY = 'system-key-secret', TOKEN = 'system-token-secret';
let logged: string[];
const answers = (status: number, body: unknown) => h.fetch.mockResolvedValue({ ok: true, status, contentType: '', body: typeof body === 'string' ? body : JSON.stringify(body) });

beforeEach(() => {
  h.fetch.mockReset();
  h.mail.mockReset().mockResolvedValue(undefined);
  // Told already, so that an alert nobody waits for cannot reach the next test.
  h.limit.mockReset().mockRejectedValue(new Error('told already'));
  for (const [name, value] of Object.entries({ ACCOUNT_SID: 'acme1', API_KEY: KEY, API_TOKEN: TOKEN, REGION: 'sg', SENDER: 'BODHNX', DLT_ENTITY_ID: '1234567890123',
    DLT_TEMPLATE_ID: '1107160000000012345', OTP_TEXT: 'Bodhinox: {code} is your code & valid for 10 minutes.' })) vi.stubEnv(`SYSTEM_SMS_${name}`, value);
  logged = [];
  for (const level of ['error', 'warn', 'log', 'info'] as const)
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { logged.push(args.map((a) => JSON.stringify(a)).join(' ')); });
});
afterEach(() => {
  const text = logged.join('\n');
  for (const secret of [PHONE, PHONE.slice(2), CODE, KEY, TOKEN]) expect(text).not.toContain(secret);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('one sign-in code by SMS (v2.3-c)', () => {
  it('sends the approved text once with the system account, and asks for no report', async () => {
    answers(200, { SMSMessage: { Sid: 'abc', Status: 'queued' } });
    expect(await sendSmsCode(PHONE, CODE)).toBe('sent');
    expect(h.fetch).toHaveBeenCalledTimes(1);
    const [url, init, options] = h.fetch.mock.calls[0];
    expect(url).toBe('https://api.exotel.com/v1/Accounts/acme1/Sms/send.json');
    expect(url).not.toContain(CODE);
    expect(init.headers.Authorization).toBe(`Basic ${Buffer.from(`${KEY}:${TOKEN}`).toString('base64')}`);
    expect(options.timeoutMs).toBe(8000);
    expect(Object.fromEntries(new URLSearchParams(init.body))).toEqual({ From: 'BODHNX', To: `+${PHONE}`, Body: `Bodhinox: ${CODE} is your code & valid for 10 minutes.`,
      EncodingType: 'plain', DltEntityId: '1234567890123', DltTemplateId: '1107160000000012345', SmsType: 'transactional' });
  });
  it.each<[string, number, unknown, 'refused' | 'unclear']>([
    ['400', 400, { RestException: { Code: 40203, Message: `bad number ${PHONE}` } }, 'refused'], ['401', 401, '', 'refused'], ['403', 403, '{}', 'refused'], ['429', 429, '{}', 'refused'],
    ['200 that says failed', 200, { SMSMessage: { Sid: 'abc', Status: 'failed' } }, 'refused'],
    ['408', 408, '', 'unclear'], ['500', 500, `${PHONE}`, 'unclear'], ['503', 503, '{}', 'unclear'], ['302', 302, '', 'unclear'],
    ['200 without an id', 200, { SMSMessage: { Status: 'queued' } }, 'unclear'], ['200 unreadable', 200, `<html>${CODE}`, 'unclear'],
  ])('%s', async (_name, status, body, expected) => {
    answers(status, body);
    expect(await sendSmsCode(PHONE, CODE)).toBe(expected);
    expect(h.fetch).toHaveBeenCalledTimes(1);
    expect(logged).toHaveLength(1);
  });
  it('is unclear after a timeout or a dropped connection, and asks once', async () => {
    for (const error of ['timeout', 'network']) {
      h.fetch.mockReset().mockResolvedValue({ ok: false, error });
      expect(await sendSmsCode(PHONE, CODE)).toBe('unclear');
      expect(h.fetch).toHaveBeenCalledTimes(1);
    }
  });
  it('sends nothing to a number that is not an Indian mobile, or without its settings', async () => {
    for (const phone of ['6581234567', '911204567890', '9800000001']) expect(await sendSmsCode(phone, CODE)).toBe('refused');
    vi.stubEnv('SYSTEM_SMS_SENDER', '');
    expect(await sendSmsCode(PHONE, CODE)).toBe('refused');
    expect(h.fetch).not.toHaveBeenCalled();
  });
  it('staging sends only to listed numbers', async () => {
    vi.stubEnv('APP_ENV', 'staging');
    vi.stubEnv('STAGING_ALLOWED_RECIPIENTS', '+919811111111');
    answers(200, { SMSMessage: { Sid: 'abc', Status: 'queued' } });
    expect(await sendSmsCode(PHONE, CODE)).toBe('refused');
    expect(h.fetch).not.toHaveBeenCalled();
    expect(await sendSmsCode('919811111111', CODE)).toBe('sent');
  });
});

describe('refusals of the system account', () => {
  beforeEach(() => { h.limit.mockResolvedValue(undefined); });
  it('a bad key, no balance or a refused DLT template is emailed to the platform owners once an hour; a bad number is not', async () => {
    vi.stubEnv('PLATFORM_ADMIN_EMAILS', 'a@bodhinox.test');
    answers(400, { RestException: { Code: 40203 } });
    expect(await sendSmsCode(PHONE, CODE)).toBe('refused');
    expect(h.limit).not.toHaveBeenCalled();
    answers(401, '');
    expect(await sendSmsCode(PHONE, CODE)).toBe('refused');
    await vi.waitFor(() => expect(h.mail).toHaveBeenCalledTimes(1));
    expect(h.limit).toHaveBeenCalledWith('mfa-sms-refused-key_invalid-alert', 'application', 1, 3600);
    const mail = JSON.stringify(h.mail.mock.calls[0][0]);
    expect(mail).toContain('key_invalid');
    for (const secret of [PHONE.slice(2), CODE, KEY, TOKEN]) expect(mail).not.toContain(secret);
    answers(403, '{}');
    expect(await sendSmsCode(PHONE, CODE)).toBe('refused');
    await vi.waitFor(() => expect(h.mail).toHaveBeenCalledTimes(2));
    h.limit.mockRejectedValue(new Error('told already'));
    expect(await sendSmsCode(PHONE, CODE)).toBe('refused');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(h.mail).toHaveBeenCalledTimes(2);
  });
});

describe('the hourly limit', () => {
  beforeEach(() => { h.limit.mockResolvedValue(undefined); });
  it('is emailed to the platform owners; a failed email or an empty list never throws', async () => {
    vi.stubEnv('PLATFORM_ADMIN_EMAILS', 'a@bodhinox.test, b@bodhinox.test');
    await alertSmsCodeLimit(200, false);
    expect(h.mail).toHaveBeenCalledWith(expect.objectContaining({ to: ['a@bodhinox.test', 'b@bodhinox.test'], text: expect.stringContaining('limit of 200 sign-in codes') }));
    h.mail.mockRejectedValue(new Error('smtp'));
    await alertSmsCodeLimit(20, true);
    expect(h.mail.mock.lastCall![0].text).toContain('limit of 20 codes by SMS in one hour to numbers that nobody confirmed yet');
    vi.stubEnv('PLATFORM_ADMIN_EMAILS', '');
    h.mail.mockClear();
    await alertSmsCodeLimit(200, false);
    expect(h.mail).not.toHaveBeenCalled();
    expect(logged.filter((line) => line.includes('hourly limit of sms codes reached'))).toHaveLength(3);
  });
});
