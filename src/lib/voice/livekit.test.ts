// ca1-e: the two LiveKit tokens and the three room-service calls of browser test calls. ca3-c: the room and the one request of a call the AI makes,
// and which answers prove that nobody was phoned. No request leaves: fetch is a fake.
import { decodeJwt, decodeProtectedHeader, jwtVerify } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { refusedBeforeProvider } from '@/lib/jobs/dispatch';
import { withLeaseScope } from '@/lib/jobs/lease';
import {
  BROWSER_TOKEN_SECONDS, browserToken, closeTestRoom, createDialRoom, createTestRoom, deleteRoom, DialRefusedError, dialPhone, LIVEKIT_TIMEOUT_MS, LivekitError, livekitConfig, removeTester,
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

describe('a call the AI makes (ca3-c)', () => {
  const OUT = 'out_3f0c9a52-7a55-4e0e-9b39-5f5b8f6f0a11';
  const dial = { callId: '5b1d9a52-7a55-4e0e-9b39-5f5b8f6f0a22', room: OUT, trunkId: 'ST_out0000001', to: '919876543210', from: '918012345678', maxCallSeconds: 300 };
  const taken = (reply: unknown = { participant_id: 'PA_1', participant_identity: 'callee', room_name: OUT, sip_call_id: 'SCL_abc123' }) => () => new Response(JSON.stringify(reply), { status: 200 });
  const refusal = (status: number, code: string, meta?: unknown) => () => new Response(JSON.stringify({ code, msg: `no ${dial.to} in ${OUT}`, meta }), { status });
  const place = (change: object = {}) => dialPhone(config, { ...dial, ...change });

  it('createDialRoom: the room of a test, that waits two minutes', async () => {
    const sent = fakeFetch(ok);
    await createDialRoom(config, { room: OUT, claim: CLAIM });
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe('https://bodhinox-test.livekit.cloud/twirp/livekit.RoomService/CreateRoom');
    expect(bodyOf(sent[0])).toEqual({
      name: OUT, empty_timeout: 120, departure_timeout: 10, max_participants: 1,
      agents: [{ agent_name: 'bodhinox-voice', metadata: JSON.stringify({ v: 1, claim: CLAIM }) }],
    });
    expect((await jwtVerify(bearer(sent[0]), key)).payload.video).toEqual({ roomCreate: true });
  });

  it('dialPhone: exactly this request, once, with a token that may only call', async () => {
    const sent = fakeFetch(taken());
    expect(await place()).toEqual({ sipCallId: 'SCL_abc123' });
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe('https://bodhinox-test.livekit.cloud/twirp/livekit.SIP/CreateSIPParticipant');
    expect(sent[0].init).toMatchObject({ method: 'POST', redirect: 'error', cache: 'no-store', headers: { 'Content-Type': 'application/json', 'X-Livekit-Request-Id': dial.callId } });
    expect(bodyOf(sent[0])).toEqual({
      sip_trunk_id: 'ST_out0000001', sip_call_to: '+919876543210', sip_number: '+918012345678', room_name: OUT,
      participant_identity: 'callee', participant_name: 'callee', hide_phone_number: true,
      ringing_timeout: '45s', max_call_duration: '360s', wait_until_answered: false,
    });
    const { payload } = await jwtVerify(bearer(sent[0]), key);
    expect(Object.keys(payload).sort()).toEqual(['exp', 'iss', 'nbf', 'sip']);
    expect(payload.sip).toEqual({ call: true });
    expect(Number(payload.exp) - Number(payload.nbf)).toBe(60);
  });

  it.each([['invalid_argument', 400], ['malformed', 400], ['unauthenticated', 401], ['permission_denied', 403], ['not_found', 404], ['bad_route', 404]])(
    'not dialled: %s with %i', async (code, status) => {
      const sent = fakeFetch(refusal(status, code));
      const error = await place().catch((e: unknown) => e) as DialRefusedError;
      expect(error).toBeInstanceOf(DialRefusedError);
      expect([error.message, error.reason, refusedBeforeProvider(error)]).toEqual(['dial_refused', code, true]);
      expect(sent).toHaveLength(1);
    });

  it('not dialled, and nothing sent: a setting is missing, or the input is not what a dial needs', async () => {
    const sent = fakeFetch(taken());
    await expect(dialPhone(null, dial)).rejects.toMatchObject({ message: 'dial_refused', reason: 'not_configured' });
    for (const change of [{ to: '9876543210' }, { to: '+919876543210' }, { to: '9109876543210' }, { to: '14155550123' }, { to: '' }, { from: '+918012345678' }, { from: '9108012345678' }, { from: '' }, { trunkId: '' },
      { trunkId: 'ST 1' }, { room: ROOM }, { room: 'out_' }, { callId: 'x\r\ny' }, { maxCallSeconds: 0 }, { maxCallSeconds: Number.NaN }, { maxCallSeconds: 1.5 }])
      await expect(place(change), JSON.stringify(change)).rejects.toMatchObject({ message: 'dial_refused', reason: 'input' });
    expect(sent).toEqual([]);
  });

  it('on staging it phones only a number of the list, and nothing is sent for another', async () => {
    const sent = fakeFetch(taken());
    vi.stubEnv('APP_ENV', 'staging');
    for (const list of ['', '+91 98765 43211', 'ig:919876543210']) {
      vi.stubEnv('STAGING_ALLOWED_RECIPIENTS', list);
      const error = await place().catch((e: unknown) => e) as DialRefusedError;
      expect([error.message, error.reason, refusedBeforeProvider(error)]).toEqual(['dial_refused', 'staging', true]);
    }
    expect(sent).toEqual([]);
    vi.stubEnv('STAGING_ALLOWED_RECIPIENTS', '+91 98765 43210');
    expect(await place()).toEqual({ sipCallId: 'SCL_abc123' });
    vi.unstubAllEnvs();
  });

  it('a job that lost its lease sends nothing, and gets the error of the lease', async () => {
    const sent = fakeFetch(taken()), lost = new Error('lease lost');
    await expect(withLeaseScope(() => { throw lost; }, () => place())).rejects.toBe(lost);
    await expect(withLeaseScope(() => { throw lost; }, () => createDialRoom(config, { room: OUT, claim: CLAIM }))).rejects.toBe(lost);
    expect(sent).toEqual([]);
    await withLeaseScope(() => {}, () => place());
    expect(sent).toHaveLength(1);
  });

  it.each<[string, () => Response, object]>([
    ['too many requests', refusal(429, 'resource_exhausted'), { code: 'refused', status: 429 }],
    ['a request that took too long', refusal(408, 'deadline_exceeded'), { code: 'refused', status: 408 }],
    ['500', refusal(500, 'internal'), { code: 'refused', status: 500 }],
    ['503', refusal(503, 'unavailable'), { code: 'refused', status: 503 }],
    ['a page of a proxy', () => new Response('<html>bad gateway</html>', { status: 502 }), { code: 'refused', status: 502 }],
    ['a listed code with a 5xx', refusal(500, 'not_found'), { code: 'refused', status: 500 }],
    ['a listed code with the status of another', refusal(404, 'invalid_argument'), { code: 'refused', status: 404 }],
    ['another code with 400', refusal(400, 'out_of_range'), { code: 'refused', status: 400 }],
    ['another code with 412', refusal(412, 'failed_precondition'), { code: 'refused', status: 412 }],
    ['the name of a method', refusal(400, 'constructor'), { code: 'refused', status: 400 }],
    ['403 without a code', () => new Response('Forbidden', { status: 403 }), { code: 'refused', status: 403 }],
    ['404 with an empty body', () => new Response(null, { status: 404 }), { code: 'refused', status: 404 }],
    ['a listed code beside the answer of the phone network', refusal(404, 'not_found', { sip_status_code: '404' }), { code: 'refused', status: 404 }],
    ['200 that is no JSON', () => new Response('ok', { status: 200 }), { code: 'unreadable', status: 200 }],
    ['200 without the id of the call', taken({}), { code: 'unreadable', status: 200 }],
    ['200 with an id that is no id', taken({ sip_call_id: 'a b' }), { code: 'unreadable', status: 200 }],
    ['200 with null', taken(null), { code: 'unreadable', status: 200 }],
  ])('unclear, the phone may ring: %s', async (_name, reply, expected) => {
    const sent = fakeFetch(reply);
    const error = await place().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LivekitError);
    expect(error).toMatchObject({ ...expected, twirp: null });
    expect(refusedBeforeProvider(error)).toBe(false);
    expect(sent).toHaveLength(1);
  });

  it('unclear: a lost connection, and no answer in 8 seconds, also when only the body is missing', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError(`fetch failed for ${dial.to}`); }));
    await expect(place()).rejects.toMatchObject({ name: 'LivekitError', code: 'unreachable', twirp: null });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const aborted = (init: RequestInit) => new Promise<never>((_resolve, reject) => { init.signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))); });
    for (const [reply, code] of [[(init: RequestInit) => aborted(init), 'timeout'],
      [async (init: RequestInit) => ({ ok: true, status: 200, json: () => aborted(init) }), 'unreadable']] as const) {
      const hanging = vi.fn((_url: string, init: RequestInit) => reply(init));
      vi.stubGlobal('fetch', hanging);
      const result = place().catch((e: unknown) => e);
      while (hanging.mock.calls.length === 0) await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      await vi.advanceTimersByTimeAsync(LIVEKIT_TIMEOUT_MS);
      expect(await result).toMatchObject({ name: 'LivekitError', code, twirp: null });
      expect(hanging).toHaveBeenCalledTimes(1);
    }
  });

  it('no error holds a number, a room, a trunk, a token or what LiveKit said, and nothing is logged', async () => {
    const logs = (['log', 'info', 'warn', 'error'] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
    const errors: unknown[] = [];
    let token = '';
    const replies: (() => Response)[] = [refusal(404, 'not_found'), refusal(500, 'internal'), taken({ sip_call_id: `${dial.to} ${OUT}` }), () => { throw new TypeError(`fetch ${dial.to} ${OUT}`); }];
    for (const reply of replies) {
      fakeFetch((sent) => { token = bearer(sent); return reply(); });
      await place().catch((e: unknown) => { errors.push(e); });
    }
    await place({ to: `+${dial.to}` }).catch((e: unknown) => { errors.push(e); });
    expect(errors).toHaveLength(5);
    for (const error of errors) {
      const e = error as Error;
      const text = [e.stack, String(e), JSON.stringify(Object.getOwnPropertyNames(e).map((name) => (e as never)[name]))].join('\n');
      for (const secret of [dial.to, dial.from, OUT, dial.trunkId, dial.callId, token, SECRET, config.apiKey, 'no 91']) expect(text).not.toContain(secret);
      expect(e.cause).toBeUndefined();
    }
    for (const log of logs) { expect(log).not.toHaveBeenCalled(); log.mockRestore(); }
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
