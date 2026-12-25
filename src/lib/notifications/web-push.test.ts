import { createDecipheriv, createECDH, generateKeyPairSync, hkdfSync } from 'node:crypto';
import { decodeJwt, decodeProtectedHeader } from 'jose';
import { describe, expect, it, vi } from 'vitest';

import { encryptPushPayload, isAllowedPushEndpoint, parseSubscription, sendWebPush, vapidAuthorization, vapidConfig, webPushAvailable, PUSH_MAX_PLAINTEXT_BYTES, PUSH_RECORD_SIZE } from './web-push';

function keys() {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const pub = publicKey.export({ format: 'jwk' });
  const priv = privateKey.export({ format: 'jwk' });
  const point = Buffer.concat([Buffer.from([4]), Buffer.from(pub.x!, 'base64url'), Buffer.from(pub.y!, 'base64url')]);
  return { VAPID_PUBLIC_KEY: point.toString('base64url'), VAPID_PRIVATE_KEY: priv.d!, VAPID_SUBJECT: 'mailto:ops@example.test' };
}
const env = keys();
const config = vapidConfig(env)!;
const FCM = 'https://fcm.googleapis.com/fcm/send/abc123';

describe('VAPID configuration', () => {
  it('is unavailable (a graceful off state) until all three keys are set and valid', () => {
    expect(webPushAvailable({})).toBe(false);
    expect(webPushAvailable({ ...env, VAPID_SUBJECT: '' })).toBe(false);
    expect(webPushAvailable({ ...env, VAPID_PUBLIC_KEY: 'short' })).toBe(false);
    expect(webPushAvailable({ ...env, VAPID_SUBJECT: 'not-a-contact' })).toBe(false);
    expect(webPushAvailable(env)).toBe(true);
  });

  it('signs an ES256 token for the push service origin', async () => {
    const header = await vapidAuthorization(FCM, config, new Date('2026-11-13T00:00:00Z'));
    expect(header).toMatch(/^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=[\w-]+$/);
    const jwt = header.slice('vapid t='.length, header.indexOf(','));
    expect(decodeProtectedHeader(jwt).alg).toBe('ES256');
    expect(decodeJwt(jwt)).toMatchObject({ aud: 'https://fcm.googleapis.com', sub: 'mailto:ops@example.test' });
  });
});

describe('push endpoints', () => {
  it('accepts only https endpoints of known push services', () => {
    expect(isAllowedPushEndpoint(FCM)).toBe(true);
    expect(isAllowedPushEndpoint('https://updates.push.services.mozilla.com/wpush/v2/x')).toBe(true);
    expect(isAllowedPushEndpoint('https://web.push.apple.com/abc')).toBe(true);
    expect(isAllowedPushEndpoint('https://wns2-par02p.notify.windows.com/w/?token=x')).toBe(true);
    for (const bad of ['http://fcm.googleapis.com/x', 'https://evil.example/fcm.googleapis.com', 'https://169.254.169.254/latest',
      'https://user:pw@fcm.googleapis.com/x', 'https://fcm.googleapis.com:8443/x', 'https://localhost/x', 42, null])
      expect(isAllowedPushEndpoint(bad), String(bad)).toBe(false);
  });

  it('validates a browser subscription’s keys', () => {
    const p256dh = Buffer.alloc(65, 4).toString('base64url');
    const auth = Buffer.alloc(16, 1).toString('base64url');
    expect(parseSubscription({ endpoint: FCM, keys: { p256dh, auth } })).toEqual({ endpoint: FCM, p256dh, auth });
    expect(parseSubscription({ endpoint: 'https://evil.example/x', keys: { p256dh, auth } })).toBeNull();
    expect(parseSubscription({ endpoint: FCM, keys: { p256dh: 'x', auth } })).toBeNull();
    expect(parseSubscription({ endpoint: FCM })).toBeNull();
  });
});

/** A device: its subscription keys and what it reads from an encrypted body (RFC 8291). */
function receiver() {
  const ecdh = createECDH('prime256v1');
  const pub = ecdh.generateKeys();
  const auth = Buffer.alloc(16, 7);
  const derive = (key: Buffer, salt: Buffer, info: Buffer, length: number) => Buffer.from(hkdfSync('sha256', key, salt, info, length));
  const open = (body: Buffer): string => {
    const salt = body.subarray(0, 16), sender = body.subarray(21, 86);
    const ikm = derive(ecdh.computeSecret(sender), auth, Buffer.concat([Buffer.from('WebPush: info\0'), pub, sender]), 32);
    const decipher = createDecipheriv('aes-128-gcm', derive(ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16),
      derive(ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
    decipher.setAuthTag(body.subarray(-16));
    const plain = Buffer.concat([decipher.update(body.subarray(86, -16)), decipher.final()]);
    expect(plain.at(-1)).toBe(2);
    return plain.subarray(0, -1).toString('utf8');
  };
  return { keys: { p256dh: pub.toString('base64url'), auth: auth.toString('base64url') }, open };
}

describe('payload encryption', () => {
  it('matches the RFC 8291 section 5 example', () => {
    const body = encryptPushPayload(Buffer.from('When I grow up, I want to be a watermelon'), {
      p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
      auth: 'BTBZMqHH6r4Tts7J_aSIgg',
    }, {
      salt: Buffer.from('DGv6ra1nlYgDCS1FRnbzlw', 'base64url'),
      localPrivateKey: Buffer.from('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw', 'base64url'),
    });
    expect(body.toString('base64url')).toBe('DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN');
  });

  it('is read back by the device, and never repeats', () => {
    const device = receiver();
    const one = encryptPushPayload(Buffer.from('Olá 안녕'), device.keys), two = encryptPushPayload(Buffer.from('Olá 안녕'), device.keys);
    expect(device.open(one)).toBe('Olá 안녕');
    expect(one.equals(two)).toBe(false);
    expect(one.subarray(0, 16).equals(two.subarray(0, 16))).toBe(false);
  });

  it('never passes one 4096-byte record', () => {
    const { keys: device } = receiver();
    expect(encryptPushPayload(Buffer.alloc(PUSH_MAX_PLAINTEXT_BYTES, 1), device)).toHaveLength(PUSH_RECORD_SIZE);
    expect(() => encryptPushPayload(Buffer.alloc(PUSH_MAX_PLAINTEXT_BYTES + 1, 1), device)).toThrow();
    expect(() => encryptPushPayload(Buffer.alloc(0), device)).toThrow();
    expect(() => encryptPushPayload(Buffer.from('x'), { ...device, auth: 'AAAA' })).toThrow();
  });
});

describe('sendWebPush', () => {
  it('sends a payload encrypted, and the empty push when the device keys cannot be used', async () => {
    const device = receiver();
    const fetch = vi.fn(async () => ({ status: 201 }));
    const last = () => (fetch.mock.calls.at(-1) as unknown as [string, RequestInit])[1];
    expect(await sendWebPush({ endpoint: FCM, ...device.keys }, { config, fetch, payload: 'hello' })).toBe('sent');
    const body = Buffer.from(last().body as Uint8Array);
    expect(device.open(body)).toBe('hello');
    expect(last().headers).toMatchObject({ 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', 'Content-Length': String(body.length) });
    const badKeys = { p256dh: Buffer.alloc(65, 4).toString('base64url'), auth: device.keys.auth };
    for (const [keysOf, payload] of [[badKeys, 'hello'], [{}, 'hello'], [device.keys, undefined]] as const) {
      expect(await sendWebPush({ endpoint: FCM, ...keysOf }, { config, fetch, payload })).toBe('sent');
      expect(last()).not.toHaveProperty('body');
      expect(Object.keys(last().headers as object)).toEqual(['Authorization', 'TTL', 'Urgency', 'Content-Length']);
      expect((last().headers as Record<string, string>)['Content-Length']).toBe('0');
    }
    expect(await sendWebPush({ endpoint: FCM, ...device.keys }, { config, fetch: async () => ({ status: 410 }), payload: 'x' })).toBe('gone');
  });

  it('sends an empty, signed POST and maps the answer', async () => {
    const fetch = vi.fn(async () => ({ status: 201 }));
    expect(await sendWebPush({ endpoint: FCM }, { config, fetch })).toBe('sent');
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(FCM);
    expect(init.body).toBeUndefined();
    expect((init.headers as Record<string, string>)['Content-Length']).toBe('0');
    expect((init.headers as Record<string, string>).Authorization).toMatch(/^vapid t=/);
    expect(init.redirect).toBe('error');
    expect(await sendWebPush({ endpoint: FCM }, { config, fetch: async () => ({ status: 410 }) })).toBe('gone');
    expect(await sendWebPush({ endpoint: FCM }, { config, fetch: async () => ({ status: 503 }) })).toBe('retry');
    expect(await sendWebPush({ endpoint: FCM }, { config, fetch: async () => ({ status: 403 }) })).toBe('rejected');
    expect(await sendWebPush({ endpoint: FCM }, { config, fetch: async () => { throw new Error('offline'); } })).toBe('retry');
  });

  it('never calls an endpoint outside the push services, or without keys', async () => {
    const fetch = vi.fn(async () => ({ status: 201 }));
    expect(await sendWebPush({ endpoint: 'https://evil.example/x' }, { config, fetch })).toBe('rejected');
    expect(await sendWebPush({ endpoint: FCM }, { config: null, fetch })).toBe('rejected');
    expect(fetch).not.toHaveBeenCalled();
  });
});
