// ca1-e: the two LiveKit tokens and the three room-service calls of browser test calls. No request leaves: fetch is a fake.
import { decodeJwt, decodeProtectedHeader, jwtVerify } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BROWSER_TOKEN_SECONDS, browserToken, closeTestRoom, createTestRoom, deleteRoom, LIVEKIT_TIMEOUT_MS, LivekitError, livekitConfig, removeTester,
  TESTER_IDENTITY, type LivekitConfig,
} from './livekit';

const SECRET = 'test-only-livekit-secret-0123456789abcdefghij';
const config: LivekitConfig = { url: 'wss://bodhinox-test.livekit.cloud', apiKey: 'APItestkey0000', apiSecret: SECRET, agentName: 'bodhinox-voice' };
const ROOM = 'app_3f0c9a52-7a55-4e0e-9b39-5f5b8f6f0a11';
const CLAIM = `bvc_${'c'.repeat(43)}`;
const key = new TextEncoder().encode(SECRET);

type Sent = { url: string; init: RequestInit };
function fakeFetch(reply: (sent: Sent) => Response | Promise<Response>) {
  const sent: Sent[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    sent.push({ url, init });
    return reply({ url, init });
  }));
  return sent;
}
const ok = () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
const twirp = (status: number, code: string) => new Response(JSON.stringify({ code, msg: `room ${ROOM} said no` }), { status });
const bearer = (sent: Sent) => String((sent.init.headers as Record<string, string>).Authorization).replace(/^Bearer /, '');
const bodyOf = (sent: Sent) => JSON.parse(String(sent.init.body)) as Record<string, unknown>;

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('livekitConfig', () => {
  const env = { LIVEKIT_API_KEY: config.apiKey, LIVEKIT_API_SECRET: SECRET, VOICE_LIVEKIT_AGENT_NAME: config.agentName };

  it('is complete only with all four settings', () => {
    expect(livekitConfig(env, config.url)).toEqual(config);
    for (const name of Object.keys(env)) expect(livekitConfig({ ...env, [name]: undefined }, config.url), name).toBeNull();
    for (const name of Object.keys(env)) expect(livekitConfig({ ...env, [name]: '' }, config.url), name).toBeNull();
    expect(livekitConfig(env, undefined)).toBeNull();
  });

  it.each(['https://bodhinox-test.livekit.cloud', 'wss://evil.example', 'wss://bodhinox-test.livekit.cloud/x', 'wss://*.livekit.cloud'])(
    'refuses the address %s', (url) => { expect(livekitConfig(env, url)).toBeNull(); });

  it('refuses a short secret and an agent name that could not be a name', () => {
    expect(livekitConfig({ ...env, LIVEKIT_API_SECRET: 'short' }, config.url)).toBeNull();
    // The voice service does not start with another name than letters, digits, _ and - (services/voice/voice_service/config.py).
    for (const name of ['two words', 'bodhinox.voice', 'x'.repeat(65)]) expect(livekitConfig({ ...env, VOICE_LIVEKIT_AGENT_NAME: name }, config.url), name).toBeNull();
    expect(livekitConfig({ ...env, LIVEKIT_API_KEY: 'has space' }, config.url)).toBeNull();
  });
});

describe('browserToken', () => {
  const now = new Date('2027-03-15T10:00:00.000Z');
  const at = Math.floor(now.getTime() / 1000);

  it('carries exactly the grants of one room with the microphone, each written out', async () => {
    const token = await browserToken(config, ROOM, now);
    const { payload } = await jwtVerify(token, key, { currentDate: now });
    expect(payload).toEqual({
      iss: config.apiKey, sub: TESTER_IDENTITY, nbf: at, exp: at + 120,
      video: {
        roomJoin: true, room: ROOM, canPublish: true, canPublishSources: ['microphone'], canSubscribe: true,
        canPublishData: false, canUpdateOwnMetadata: false,
      },
    });
    expect(decodeProtectedHeader(token)).toEqual({ alg: 'HS256', typ: 'JWT' });
  });

  it('denies data and metadata with an explicit false: LiveKit allows what a token leaves out', async () => {
    const { video } = decodeJwt(await browserToken(config, ROOM, now)) as { video: Record<string, unknown> };
    expect(video.canPublishData).toBe(false);
    expect(video.canUpdateOwnMetadata).toBe(false);
    for (const grant of ['roomCreate', 'roomAdmin', 'roomList', 'roomRecord', 'ingressAdmin', 'hidden', 'recorder', 'agent']) expect(video).not.toHaveProperty(grant);
  });

  it('lives two minutes and not a second longer', async () => {
    expect(BROWSER_TOKEN_SECONDS).toBe(120);
    const token = await browserToken(config, ROOM, now);
    await expect(jwtVerify(token, key, { currentDate: new Date(now.getTime() + 119_000) })).resolves.toBeTruthy();
    await expect(jwtVerify(token, key, { currentDate: new Date(now.getTime() + 121_000) })).rejects.toThrow();
    await expect(jwtVerify(token, key, { currentDate: new Date(now.getTime() - 5_000) })).rejects.toThrow();
  });

  it('has the fixed identity, no room configuration, no dispatch and nothing about the member', async () => {
    const payload = decodeJwt(await browserToken(config, ROOM, now));
    expect(payload.sub).toBe('tester');
    for (const claim of ['roomConfig', 'room_config', 'metadata', 'name', 'attributes', 'sip', 'kind']) expect(payload).not.toHaveProperty(claim);
    expect(JSON.stringify(payload)).not.toContain('bvc_');
    expect(JSON.stringify(payload)).not.toContain(config.agentName);
  });

  it('is not accepted with another secret', async () => {
    await expect(jwtVerify(await browserToken(config, ROOM, now), new TextEncoder().encode('x'.repeat(44)), { currentDate: now })).rejects.toThrow();
  });
});

describe('room service calls', () => {
  it('CreateRoom: one person, short timeouts and one agent dispatch that carries the claim', async () => {
    const sent = fakeFetch(ok);
    await createTestRoom(config, { room: ROOM, claim: CLAIM });
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe('https://bodhinox-test.livekit.cloud/twirp/livekit.RoomService/CreateRoom');
    expect(sent[0].init.method).toBe('POST');
    expect((sent[0].init.headers as Record<string, string>)['Content-Type']).toBe('application/json');
    expect(bodyOf(sent[0])).toEqual({
      name: ROOM, empty_timeout: 60, departure_timeout: 10, max_participants: 1,
      agents: [{ agent_name: 'bodhinox-voice', metadata: JSON.stringify({ v: 1, claim: CLAIM }) }],
    });
    const { payload } = await jwtVerify(bearer(sent[0]), key);
    expect(payload.iss).toBe(config.apiKey);
    expect(payload.video).toEqual({ roomCreate: true });
    expect(payload.sub).toBeUndefined();
    expect(Number(payload.exp) - Number(payload.nbf)).toBe(60);
    // The claim is in the body for LiveKit and nowhere in the token.
    expect(JSON.stringify(payload)).not.toContain(CLAIM);
  });

  it('RemoveParticipant: the tester of that room, with a cutoff that refuses the tokens issued until now', async () => {
    const sent = fakeFetch(ok);
    const now = new Date('2027-03-15T10:00:00.400Z');
    await removeTester(config, ROOM, now);
    expect(sent[0].url).toBe('https://bodhinox-test.livekit.cloud/twirp/livekit.RoomService/RemoveParticipant');
    expect(bodyOf(sent[0])).toEqual({ room: ROOM, identity: 'tester', revoke_token_ts: Math.floor(now.getTime() / 1000) + 1 });
    // Admin of this one room only.
    expect((await jwtVerify(bearer(sent[0]), key)).payload.video).toEqual({ roomAdmin: true, room: ROOM });
  });

  it('DeleteRoom names the room and needs roomCreate', async () => {
    const sent = fakeFetch(ok);
    await deleteRoom(config, ROOM);
    expect(sent[0].url).toBe('https://bodhinox-test.livekit.cloud/twirp/livekit.RoomService/DeleteRoom');
    expect(bodyOf(sent[0])).toEqual({ room: ROOM });
    expect((await jwtVerify(bearer(sent[0]), key)).payload.video).toEqual({ roomCreate: true });
  });

  it('uses the India address as it is set', async () => {
    const sent = fakeFetch(ok);
    await deleteRoom({ ...config, url: 'wss://bodhinox-test.india.rtc.livekit.cloud' }, ROOM);
    expect(sent[0].url).toBe('https://bodhinox-test.india.rtc.livekit.cloud/twirp/livekit.RoomService/DeleteRoom');
  });

  it('"not found" is success for removing and deleting, by status or by code', async () => {
    fakeFetch(() => twirp(404, 'not_found'));
    await expect(removeTester(config, ROOM)).resolves.toBeUndefined();
    await expect(deleteRoom(config, ROOM)).resolves.toBeUndefined();
    fakeFetch(() => twirp(400, 'not_found'));
    await expect(deleteRoom(config, ROOM)).resolves.toBeUndefined();
  });

  it('"not found" is NOT success for CreateRoom, and any other refusal fails every call', async () => {
    fakeFetch(() => twirp(404, 'not_found'));
    await expect(createTestRoom(config, { room: ROOM, claim: CLAIM })).rejects.toMatchObject({ code: 'refused', status: 404 });
    fakeFetch(() => twirp(401, 'unauthenticated'));
    await expect(createTestRoom(config, { room: ROOM, claim: CLAIM })).rejects.toMatchObject({ code: 'refused', status: 401 });
    await expect(removeTester(config, ROOM)).rejects.toBeInstanceOf(LivekitError);
    fakeFetch(() => new Response('<html>bad gateway</html>', { status: 502 }));
    await expect(deleteRoom(config, ROOM)).rejects.toMatchObject({ code: 'refused', status: 502 });
  });

  it('gives each request 8 seconds, never follows a redirect and sends once', async () => {
    const sent = fakeFetch(ok);
    await createTestRoom(config, { room: ROOM, claim: CLAIM });
    expect(LIVEKIT_TIMEOUT_MS).toBe(8_000);
    expect(sent[0].init.signal).toBeInstanceOf(AbortSignal);
    expect(sent[0].init.redirect).toBe('error');
    expect(sent).toHaveLength(1);
  });

  it('a request that LiveKit does not answer in 8 seconds is a timeout', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const hanging = vi.fn((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal!.addEventListener('abort', () => reject(new DOMException(`aborted ${ROOM}`, 'AbortError')));
    }));
    vi.stubGlobal('fetch', hanging);
    let result: unknown = 'pending';
    void createTestRoom(config, { room: ROOM, claim: CLAIM }).then(() => { result = 'done'; }, (error: unknown) => { result = error; });
    // Signing the server token is real work; the clock starts with the request.
    while (hanging.mock.calls.length === 0) await new Promise((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(7_999);
    expect(result).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    await new Promise((resolve) => setImmediate(resolve));
    expect(result).toMatchObject({ code: 'timeout', status: 0 });
    expect(hanging).toHaveBeenCalledTimes(1);
  });

  it('a network error is "unreachable"', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError(`fetch failed for ${ROOM} with ${CLAIM}`); }));
    await expect(createTestRoom(config, { room: ROOM, claim: CLAIM })).rejects.toMatchObject({ code: 'unreachable', status: 0 });
  });

  it('no error holds a secret, a token, the claim, the room or what LiveKit said', async () => {
    const errors: unknown[] = [];
    const keep = (error: unknown) => { errors.push(error); };
    let token = '';
    fakeFetch((sent) => { token = bearer(sent); return twirp(500, 'internal'); });
    await createTestRoom(config, { room: ROOM, claim: CLAIM }).catch(keep);
    await removeTester(config, ROOM).catch(keep);
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError(`fetch failed for ${ROOM} with ${CLAIM} and ${SECRET}`); }));
    await deleteRoom(config, ROOM).catch(keep);
    expect(errors).toHaveLength(3);
    for (const error of errors) {
      const e = error as Error;
      const text = [e.message, e.stack, String(e), JSON.stringify(e), JSON.stringify(Object.getOwnPropertyNames(e).map((name) => (e as never)[name])), String(e.cause)].join('\n');
      for (const secret of [SECRET, CLAIM, ROOM, token, config.apiKey, 'said no']) expect(text).not.toContain(secret);
      expect(e.cause).toBeUndefined();
    }
  });
});

describe('closeTestRoom', () => {
  it('removes the person first, then deletes the room', async () => {
    const sent = fakeFetch(ok);
    expect(await closeTestRoom(config, ROOM)).toBe(true);
    expect(sent.map((s) => s.url.split('/').at(-1))).toEqual(['RemoveParticipant', 'DeleteRoom']);
  });

  it('counts a room that is already gone as closed', async () => {
    fakeFetch(() => twirp(404, 'not_found'));
    expect(await closeTestRoom(config, ROOM)).toBe(true);
  });

  it('still deletes the room when the person could not be removed, reports false and never throws', async () => {
    const sent = fakeFetch((s) => (s.url.endsWith('RemoveParticipant') ? twirp(500, 'internal') : ok()));
    expect(await closeTestRoom(config, ROOM)).toBe(false);
    expect(sent.map((s) => s.url.split('/').at(-1))).toEqual(['RemoveParticipant', 'DeleteRoom']);
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('down'); }));
    expect(await closeTestRoom(config, ROOM)).toBe(false);
  });
});
