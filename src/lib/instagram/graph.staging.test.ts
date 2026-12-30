import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { commentOnMedia, replyToComment, sendPrivateReply, sendText, subscribe } from './graph';
import { StagingSendRefusedError } from '@/lib/runtime/staging-guard';

// v1.1-a: in staging, Instagram messages go only to allow-listed ids, and comment replies only with ig:comments.

vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({}) }));

const TOKEN = 'IGAA-test-only-token';
const fetchMock = vi.fn();
const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => ok({ recipient_id: '222', message_id: 'mid-1', id: '999', success: true }));
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

const staging = (list: string) => { vi.stubEnv('APP_ENV', 'staging'); vi.stubEnv('STAGING_ALLOWED_RECIPIENTS', list); };

describe('Instagram sends in staging', () => {
  it('refuses an unlisted Instagram user before the request', async () => {
    staging('ig:333');
    await expect(sendText('111', TOKEN, '222', 'Hello')).rejects.toBeInstanceOf(StagingSendRefusedError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends to a listed Instagram user', async () => {
    staging('ig:222');
    await expect(sendText('111', TOKEN, '222', 'Hello')).resolves.toMatchObject({ recipientId: '222' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('comment replies (private and public) need ig:comments', async () => {
    staging('ig:222');
    await expect(sendPrivateReply('111', TOKEN, '333', 'Thanks')).rejects.toBeInstanceOf(StagingSendRefusedError);
    await expect(replyToComment('333', TOKEN, 'Thanks')).rejects.toBeInstanceOf(StagingSendRefusedError);
    await expect(commentOnMedia('444', TOKEN, 'Hi')).rejects.toBeInstanceOf(StagingSendRefusedError);
    expect(fetchMock).not.toHaveBeenCalled();
    staging('ig:comments');
    await sendPrivateReply('111', TOKEN, '333', 'Thanks');
    await replyToComment('333', TOKEN, 'Thanks');
    await commentOnMedia('444', TOKEN, 'Hi');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('a POST without a recipient (webhook subscription) passes', async () => {
    staging('');
    await subscribe('111', TOKEN, ['messages']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('APP_ENV unset: sends to anyone with an unchanged body', async () => {
    vi.stubEnv('APP_ENV', '');
    vi.stubEnv('STAGING_ALLOWED_RECIPIENTS', '');
    await sendText('111', TOKEN, '222', 'Hello');
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(JSON.parse(String(init.body))).toEqual({ recipient: { id: '222' }, message: { text: 'Hello' } });
  });
});
