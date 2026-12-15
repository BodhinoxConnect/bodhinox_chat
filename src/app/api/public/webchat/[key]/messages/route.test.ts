import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { calledAny, expectNoLeak, KEY, mocks, params, post, resetMocks, TOKEN } from '../../_lib/route-mocks';

vi.mock('@/lib/webchat/public-config', async (orig) => ({ ...(await orig<object>()), widgetGate: (...a: unknown[]) => mocks.widgetGate(...a) }));
vi.mock('@/lib/webchat/ingest', async (orig) => ({ ...(await orig<object>()),
  ingestWebchatMessage: (...a: unknown[]) => mocks.ingestWebchatMessage(...a),
  listVisitorMessages: (...a: unknown[]) => mocks.listVisitorMessages(...a) }));
vi.mock('@/lib/webchat/limits', () => ({ limitBurst: (...a: unknown[]) => mocks.limitBurst(...a),
  limitMessageIp: (...a: unknown[]) => mocks.limitMessageIp(...a),
  limitMessageVisitor: (...a: unknown[]) => mocks.limitMessageVisitor(...a), limitPoll: (...a: unknown[]) => mocks.limitPoll(...a) }));

import { WebchatPublicError } from '@/lib/webchat/ingest';
import { GET, POST } from './route';

const CLIENT_ID = '0f0f0f0f-0000-4000-8000-000000000001';
const MESSAGE_ID = '33333333-3333-4333-8333-333333333333';
const auth = { authorization: `Bearer ${TOKEN}` };
const send = (b: unknown = { text: 'Hello', client_message_id: CLIENT_ID }, headers: Record<string, string> = auth) =>
  POST(post(`${KEY}/messages`, b, headers), params());
const poll = (query = '', headers: Record<string, string> = auth) =>
  GET(new Request(`https://app.test/api/public/webchat/${KEY}/messages${query}`, { headers }), params());

beforeEach(() => {
  resetMocks();
  vi.stubEnv('WEBCHAT_ENABLED', 'true');
  vi.stubEnv('APP_URL', 'https://app.test');
  mocks.ingestWebchatMessage.mockResolvedValue({ messageId: MESSAGE_ID, at: new Date('2027-02-05T10:00:00Z'), duplicate: false });
  mocks.listVisitorMessages.mockResolvedValue([{ id: MESSAGE_ID, from: 'visitor', text: 'Hello', at: '2027-02-05T10:00:00.000Z' }]);
});
afterEach(() => vi.unstubAllEnvs());

describe('[SEC-01] POST /api/public/webchat/[key]/messages', () => {
  it('answers 404 before anything while the switch is off', async () => {
    vi.stubEnv('WEBCHAT_ENABLED', '');
    expect((await send()).status).toBe(404);
    expect((await poll()).status).toBe(404);
    expect(calledAny()).toBe(false);
  });

  it('answers 404 for a malformed key', async () => {
    expect((await POST(post('wk_x/messages', {}), params('wk_x'))).status).toBe(404);
    expect(mocks.widgetGate).not.toHaveBeenCalled();
  });

  it('refuses a foreign Origin (403), a large body (413) and bad input (400)', async () => {
    expect((await send(undefined, { ...auth, origin: 'https://evil.test' })).status).toBe(403);
    expect((await send({ text: 'x'.repeat(17_000), client_message_id: CLIENT_ID })).status).toBe(413);
    expect((await send('"text"')).status).toBe(400);
    expect((await send({ text: 'x'.repeat(4001), client_message_id: CLIENT_ID })).status).toBe(400);
    expect((await send({ text: 'a\u0000b', client_message_id: CLIENT_ID })).status).toBe(400);
    expect((await send({ text: 'hi', client_message_id: 'nope' })).status).toBe(400);
    expect(mocks.ingestWebchatMessage).not.toHaveBeenCalled();
  });

  it('needs the bearer token (401) and maps an unknown one to 401', async () => {
    const missing = await send(undefined, {});
    expect(missing.status).toBe(401);
    expect(await missing.json()).toEqual({ code: 'unauthorized' });
    mocks.ingestWebchatMessage.mockRejectedValueOnce(new WebchatPublicError('unauthorized'));
    expect((await send()).status).toBe(401);
  });

  it('stores the message (201) and repeats a duplicate with 200', async () => {
    const response = await send();
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ id: MESSAGE_ID, at: '2027-02-05T10:00:00.000Z', duplicate: false });
    expect(mocks.ingestWebchatMessage.mock.calls[0][0]).toMatchObject({ clientMessageId: CLIENT_ID, text: 'Hello' });
    mocks.ingestWebchatMessage.mockResolvedValueOnce({ messageId: MESSAGE_ID, at: new Date('2027-02-05T10:00:00Z'), duplicate: true });
    const again = await send();
    expect(again.status).toBe(200);
    await expectNoLeak(again);
    expect((await again.json()).duplicate).toBe(true);
  });

  it('answers a filled honeypot with a success-shaped body and stores nothing', async () => {
    const response = await send({ text: 'buy now', client_message_id: CLIENT_ID, website: 'x' });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ id: CLIENT_ID, duplicate: false });
    expect(mocks.ingestWebchatMessage).not.toHaveBeenCalled();
  });

  it('answers 429 with Retry-After on the per-IP limit, before any transaction', async () => {
    mocks.limitMessageIp.mockResolvedValue({ success: false, remaining: 0, reset: Date.now() + 40_000, limit: 120 });
    const response = await send();
    expect(response.status).toBe(429);
    expect(response.headers.get('retry-after')).toBeTruthy();
    expect(await response.json()).toEqual({ code: 'too_many' });
    expect(mocks.ingestWebchatMessage).not.toHaveBeenCalled();
    expect(mocks.limitMessageVisitor).not.toHaveBeenCalled();
  });

  it('runs the per-visitor and per-widget limits only through ingest (after the token matched a visitor)', async () => {
    await send();
    expect(mocks.limitMessageVisitor).not.toHaveBeenCalled();
    const input = mocks.ingestWebchatMessage.mock.calls[0][0] as { limit: () => Promise<unknown> };
    await input.limit();
    expect(mocks.limitMessageVisitor).toHaveBeenCalledWith(expect.any(String), expect.stringMatching(/^[0-9a-f]{64}$/));
  });
});

describe('[SEC-01] GET /api/public/webchat/[key]/messages', () => {
  it('lists the visitor chat with fixed fields', async () => {
    const response = await poll(`?after=${MESSAGE_ID}`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ messages: [{ id: MESSAGE_ID, from: 'visitor', text: 'Hello', at: '2027-02-05T10:00:00.000Z' }] });
    expect(mocks.listVisitorMessages.mock.calls[0][0]).toMatchObject({ after: MESSAGE_ID });
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  it('needs the token (401), refuses a malformed cursor (400) and rate limits (429)', async () => {
    expect((await poll('', {})).status).toBe(401);
    expect((await poll('?after=abc')).status).toBe(400);
    mocks.limitPoll.mockReturnValue({ success: false, remaining: 0, reset: Date.now() + 1000, limit: 60 });
    expect((await poll()).status).toBe(429);
  });
});
