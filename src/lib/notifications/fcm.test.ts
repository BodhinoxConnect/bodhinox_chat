import { generateKeyPairSync } from 'node:crypto';
import { decodeJwt } from 'jose';
import { describe, expect, it, vi } from 'vitest';
import { FCM_NO_ANSWER, fcmAccessToken, phonePushConfig, reportUnusablePhonePush, sendToPhone, type FcmConfig } from './fcm';

const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const env = { PHONE_PUSH_SEND_ENABLED: 'true', FIREBASE_PROJECT_ID: 'demo-project', FIREBASE_CLIENT_EMAIL: 'push@example.invalid', FIREBASE_PRIVATE_KEY: pem };
let n = 0;
/** The access token is kept per service account, so each test has its own. */
const config = (): FcmConfig => ({ projectId: 'demo-project', clientEmail: `push${n++}@example.invalid`, privateKey: pem });
const refusal = (status: number, code?: string, headers?: Record<string, string>) => Response.json(
  { error: { status: 'NOT_FOUND', message: 'the token is secret-token', details: code ? [{ '@type': 'x', errorCode: code }] : [] } }, { status, headers });
const answers = (...list: (Response | Error)[]) => vi.fn(async (url: string, init: RequestInit) => {
  void url; void init;
  const next = list.shift();
  if (!next || next instanceof Error) throw next ?? new Error('one call too many');
  return next;
});
const signedIn = (accessToken = 'access') => Response.json({ access_token: accessToken, expires_in: 3600 });
/** One send, after a sign-in that is not counted. */
async function send(fetch: ReturnType<typeof answers>) {
  const account = config();
  await fcmAccessToken(account, answers(signedIn()));
  return sendToPhone(account, 'secret-token', { type: 'message' }, fetch);
}

describe('phonePushConfig', () => {
  it('is on only for exactly true and all three keys in the right form', () => {
    expect(phonePushConfig(env)).toEqual({ projectId: 'demo-project', clientEmail: 'push@example.invalid', privateKey: pem.trim() });
    expect(phonePushConfig({ ...env, FIREBASE_PRIVATE_KEY: pem.replace(/\n/g, '\\n') })?.privateKey).toBe(pem.trim());
    for (const wrong of [
      { PHONE_PUSH_SEND_ENABLED: undefined }, { PHONE_PUSH_SEND_ENABLED: '1' }, { PHONE_PUSH_SEND_ENABLED: 'TRUE' },
      { FIREBASE_PROJECT_ID: '' }, { FIREBASE_PROJECT_ID: '../other' }, { FIREBASE_CLIENT_EMAIL: undefined }, { FIREBASE_CLIENT_EMAIL: 'push' },
      { FIREBASE_PRIVATE_KEY: undefined }, { FIREBASE_PRIVATE_KEY: 'abc' },
    ]) expect(phonePushConfig({ ...env, ...wrong })).toBeNull();
  });
});

describe('reportUnusablePhonePush', () => {
  it('says one fixed sentence when the switch is on and the keys cannot be used, and nothing else ever', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await reportUnusablePhonePush(env);
    await reportUnusablePhonePush({ ...env, PHONE_PUSH_SEND_ENABLED: '', FIREBASE_PRIVATE_KEY: '' });
    expect(logged).not.toHaveBeenCalled();
    const broken = pem.slice(0, 60);
    for (const wrong of [{ FIREBASE_PROJECT_ID: '' }, { FIREBASE_CLIENT_EMAIL: 'secret-name' }, { FIREBASE_PRIVATE_KEY: broken }]) await reportUnusablePhonePush({ ...env, ...wrong });
    expect(logged.mock.calls).toEqual(Array(3).fill(
      ['[notifications] PHONE_PUSH_SEND_ENABLED is on, but the FIREBASE_ variables are missing or unusable: no phone alert is sent']));
    logged.mockRestore();
  });
});

describe('fcmAccessToken', () => {
  it('signs in once for several phones that ask together', async () => {
    const account = config(), fetch = answers(signedIn());
    expect(await Promise.all([1, 2, 3].map(() => fcmAccessToken(account, fetch)))).toEqual(['access', 'access', 'access']);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('signs in as the service account for messaging only, and keeps the token until shortly before it ends', async () => {
    const account = config();
    const fetch = answers(Response.json({ access_token: 'one', expires_in: 3600 }), Response.json({ access_token: 'two', expires_in: 3600 }));
    expect(await fcmAccessToken(account, fetch)).toBe('one');
    expect(await fcmAccessToken(account, fetch)).toBe('one');
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe('https://oauth2.googleapis.com/token');
    expect(decodeJwt((init.body as URLSearchParams).get('assertion')!)).toMatchObject({
      iss: account.clientEmail, aud: 'https://oauth2.googleapis.com/token', scope: 'https://www.googleapis.com/auth/firebase.messaging' });
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 56 * 60_000 });
    try { expect(await fcmAccessToken(account, fetch)).toBe('two'); } finally { vi.useRealTimers(); }
  });

  it('says nothing of the key or of Google\'s answer when it is refused', async () => {
    const error = await fcmAccessToken(config(), answers(Response.json({ error_description: 'secret words' }, { status: 400 }))).catch((e: Error) => e);
    expect(String(error)).toBe('Error: Google sign-in for Firebase refused (400)');
  });
});

describe('sendToPhone', () => {
  it('sends data only, for both kinds of phone, with a limit on time and no redirects', async () => {
    const fetch = answers(new Response('{}'));
    expect(await send(fetch)).toBe('SENT');
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe('https://fcm.googleapis.com/v1/projects/demo-project/messages:send');
    expect(init).toMatchObject({ method: 'POST', redirect: 'error', headers: { Authorization: 'Bearer access' }, signal: expect.any(AbortSignal) });
    const { message } = JSON.parse(init.body as string);
    expect(message).toMatchObject({ token: 'secret-token', data: { type: 'message' }, android: { priority: 'HIGH' }, apns: { payload: { aps: { 'content-available': 1 } } } });
    expect(message).not.toHaveProperty('notification');
  });

  it('calls a token dead only on Firebase\'s own word: a wrong project answers 404 too', async () => {
    expect(await send(answers(refusal(404, 'UNREGISTERED')))).toBe('UNREGISTERED');
    expect(await send(answers(refusal(404)))).toBe('NOT_FOUND');
    expect(await send(answers(new Response('<html>', { status: 404 })))).toBe('HTTP_404');
    expect(await send(answers(refusal(400, 'not a code: secret-token')))).toBe('HTTP_400');
  });

  it('drops an access token Firebase refuses, but not over Apple\'s key', async () => {
    const account = config();
    const bearer = (fetch: ReturnType<typeof answers>) => fetch.mock.calls.filter(([url]) => url.includes('messages:send'))
      .map(([, init]) => (init.headers as Record<string, string>).Authorization);
    const fetch = answers(signedIn('old'), refusal(401, 'THIRD_PARTY_AUTH_ERROR'), new Response('', { status: 401 }), signedIn('new'), new Response('{}'));
    const codes = [];
    for (let i = 0; i < 3; i++) codes.push(await sendToPhone(account, 'secret-token', {}, fetch));
    expect(codes).toEqual(['THIRD_PARTY_AUTH_ERROR', 'HTTP_401', 'SENT']);
    expect(bearer(fetch)).toEqual(['Bearer old', 'Bearer old', 'Bearer new']);
  });

  it('knows which codes mean that Firebase itself does not work', () => {
    for (const code of ['NO_ANSWER', 'UNAVAILABLE', 'INTERNAL', 'UNAUTHENTICATED', 'HTTP_401', 'HTTP_500', 'HTTP_502', 'HTTP_503']) expect(code).toMatch(FCM_NO_ANSWER);
    for (const code of ['SENT', 'UNREGISTERED', 'THIRD_PARTY_AUTH_ERROR', 'SENDER_ID_MISMATCH', 'QUOTA_EXCEEDED', 'HTTP_404']) expect(code).not.toMatch(FCM_NO_ANSWER);
  });

  it('tries once more when Firebase is busy, never after an unclear answer or for a long wait', async () => {
    const soon = { 'retry-after': '0' };
    expect(await send(answers(refusal(503, 'UNAVAILABLE', soon), new Response('{}')))).toBe('SENT');
    const busy = answers(refusal(429, 'QUOTA_EXCEEDED', soon), refusal(429, 'QUOTA_EXCEEDED', soon), new Response('{}'));
    expect(await send(busy)).toBe('QUOTA_EXCEEDED');
    expect(busy).toHaveBeenCalledTimes(2);
    for (const [once, code] of [[refusal(429, 'QUOTA_EXCEEDED', { 'retry-after': '60' }), 'QUOTA_EXCEEDED'],
      [refusal(500, 'INTERNAL', soon), 'INTERNAL'], [new Error('timed out with secret-token'), 'NO_ANSWER']] as const) {
      const fetch = answers(once, new Response('{}'));
      expect(await send(fetch)).toBe(code);
      expect(fetch).toHaveBeenCalledTimes(1);
    }
  });
});
