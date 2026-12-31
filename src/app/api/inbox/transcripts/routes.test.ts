// v1.5-a: GET /api/inbox/transcripts, POST /api/inbox/transcripts/[messageId] and the transcript direction of Translate.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ requireRole: vi.fn(), requirePermission: vi.fn(), can: vi.fn(), limit: vi.fn(), list: vi.fn(), available: vi.fn(), visible: vi.fn(),
  enqueue: vi.fn(), room: vi.fn(), translate: vi.fn() }));
vi.mock('@/lib/auth/account', () => ({ requireRole: h.requireRole,
  toErrorResponse: (e: Error & { status?: number }) => new Response(null, { status: e.status ?? 500 }) }));
vi.mock('@/lib/auth/permissions', () => ({ requirePermission: h.requirePermission, can: h.can }));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: h.limit, rateLimitResponse: () => new Response(null, { status: 429 }), RATE_LIMITS: {} }));
vi.mock('@/lib/db/tenant', () => ({ withTenant: async (_c: unknown, fn: (tx: unknown) => unknown) => fn({}) }));
vi.mock('@/lib/ai/settings', () => ({ isAiFeatureAvailable: async () => ({ ok: true }) }));
vi.mock('@/lib/ai/transcribe/repo', () => ({ listConversationTranscripts: h.list, transcriptsAvailable: h.available, messageIsVisible: h.visible }));
vi.mock('@/lib/ai/transcribe/enqueue', () => ({ enqueueTranscription: h.enqueue, requireTranscriptionRoom: h.room }));
vi.mock('@/lib/ai/assist/translate', () => ({ DRAFT_MAX_CHARS: 4000, translateAvailability: vi.fn(), translateDraft: vi.fn(), translateIncoming: vi.fn(), translateTranscript: h.translate }));

import { POST as translate } from '../../ai/assist/translate/route';
import { GET } from './route';
import { POST } from './[messageId]/route';

const ID = '33333333-3333-4333-8333-333333333333';
const ctx = { accountId: '11111111-1111-4111-8111-111111111111', userId: '22222222-2222-4222-8222-222222222222', role: 'agent' };
const get = (query = `?conversation_id=${ID}`) => GET(new Request(`http://x/api/inbox/transcripts${query}`));
const post = (messageId = ID) => POST(new Request('http://x', { method: 'POST' }), { params: Promise.resolve({ messageId }) });
const translateNote = (over = {}) => translate(new Request('http://x', { method: 'POST', body: JSON.stringify({ conversationId: ID, direction: 'transcript', messageId: ID, ...over }) }));
const forbidden = () => Object.assign(new Error('no'), { status: 403 });

beforeEach(() => {
  vi.stubEnv('VOICE_TRANSCRIPTS_ENABLED', 'true');
  h.requireRole.mockReset().mockResolvedValue(ctx);
  h.requirePermission.mockReset().mockResolvedValue(undefined);
  h.can.mockReset().mockResolvedValue(true);
  h.limit.mockReset().mockReturnValue({ success: true });
  h.list.mockReset().mockResolvedValue([]);
  h.available.mockReset().mockResolvedValue(true);
  h.visible.mockReset().mockResolvedValue(true);
  h.enqueue.mockReset().mockResolvedValue('queued');
  h.room.mockReset().mockResolvedValue(undefined);
  h.translate.mockReset().mockResolvedValue({ ok: true, text: 'Hola', language: 'es' });
});
afterEach(() => vi.unstubAllEnvs());

it('answers 404 before the session while the switch is off, and Translate refuses the direction', async () => {
  vi.stubEnv('VOICE_TRANSCRIPTS_ENABLED', '');
  expect((await get()).status).toBe(404);
  expect((await post()).status).toBe(404);
  expect(h.requireRole).not.toHaveBeenCalled();
  expect((await translateNote()).status).toBe(400);
  expect(h.translate).not.toHaveBeenCalled();
});

describe('GET', () => {
  it('lists the transcripts and what an agent may do, never cached', async () => {
    const row = { message_id: ID, status: 'ready', text: 'Hi', language: 'en', error_code: null };
    h.list.mockResolvedValue([row]);
    const res = await get();
    expect(await res.json()).toEqual({ transcripts: [row], can_transcribe: true, can_translate: true, auto_transcribe: true });
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    expect(h.requireRole).toHaveBeenCalledWith('viewer');
    expect(h.list).toHaveBeenCalledWith({}, ctx.accountId, ID);
  });

  it('lets a viewer, and an agent without the AI permission, only read', async () => {
    h.requireRole.mockResolvedValueOnce({ ...ctx, role: 'viewer' });
    expect(await (await get()).json()).toMatchObject({ can_transcribe: false, can_translate: false, auto_transcribe: true });
    h.can.mockResolvedValueOnce(false);
    expect(await (await get()).json()).toMatchObject({ can_transcribe: false, can_translate: false });
  });

  it('refuses a malformed id', async () => {
    expect((await get('?conversation_id=1')).status).toBe(400);
    expect(h.list).not.toHaveBeenCalled();
  });
});

describe('POST', () => {
  it.each([['queued', 202, { status: 'pending' }], ['exists', 200, { status: 'exists' }], ['limit', 409, { reason: 'limit' }], ['not_audio', 422, { reason: 'not_audio' }]])(
    'answers %s with %i', async (result, status, body) => {
      h.enqueue.mockResolvedValue(result);
      const res = await post();
      expect([res.status, await res.json()]).toEqual([status, body]);
      expect(h.enqueue).toHaveBeenCalledWith({ accountId: ctx.accountId, messageId: ID, requestedBy: ctx.userId });
    });

  it("checks the member's own AI limit before it queues, only with the switch on (backlog 367)", async () => {
    h.room.mockRejectedValue(Object.assign(new Error('own limit'), { status: 402 }));
    expect((await post()).status).toBe(202);
    expect(h.room).not.toHaveBeenCalled();
    h.enqueue.mockClear();
    vi.stubEnv('MEMBER_AI_LIMITS_ENABLED', 'true');
    expect((await post()).status).toBe(402);
    expect(h.room).toHaveBeenCalledExactlyOnceWith(ctx.accountId, ctx.userId, ID);
    expect(h.enqueue).not.toHaveBeenCalled();
    h.room.mockResolvedValue(undefined);
    expect((await post()).status).toBe(202);
  });

  it('queues nothing for a hidden chat, a feature that is off, a bad id, a refused member or over the rate limit', async () => {
    h.visible.mockResolvedValueOnce(false);
    expect((await post()).status).toBe(404);
    h.available.mockResolvedValueOnce(false);
    expect((await post()).status).toBe(409);
    expect((await post('1')).status).toBe(400);
    h.requireRole.mockRejectedValueOnce(forbidden());
    expect((await post()).status).toBe(403);
    expect(h.requireRole).toHaveBeenCalledWith('agent');
    h.requirePermission.mockRejectedValueOnce(forbidden());
    expect((await post()).status).toBe(403);
    h.limit.mockReturnValueOnce({ success: false });
    expect((await post()).status).toBe(429);
    expect(h.enqueue).not.toHaveBeenCalled();
  });
});

it('translates one transcript and refuses a bad message id', async () => {
  expect(await (await translateNote()).json()).toMatchObject({ ok: true, text: 'Hola' });
  expect(h.translate).toHaveBeenCalledWith(expect.objectContaining({ accountId: ctx.accountId }), ID, ID);
  expect((await translateNote({ messageId: 'x' })).status).toBe(400);
});
