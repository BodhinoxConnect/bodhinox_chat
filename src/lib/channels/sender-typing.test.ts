// Instagram AI Phase 3: the "typing..." sender action and the AI's quick
// replies on the wire. Typing is best effort: inside the window only, one call
// with a short timeout, never retried, never thrown, never logged.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encrypt } from '@/lib/whatsapp/encryption';
import { sendInstagramChoices, sendInstagramTypingOn, type InstagramTarget } from './sender';
import { aiQuickReplies } from '@/lib/ai/instagram-send';

const ENV = {
  INSTAGRAM_ENABLED: 'true', INSTAGRAM_APP_ID: '123', INSTAGRAM_APP_SECRET: 'test-only-secret',
  INSTAGRAM_WEBHOOK_VERIFY_TOKEN: 'test-only-verify', APP_URL: 'https://app.example.test',
};
const now = new Date('2026-11-10T12:00:00Z');
const target = (hoursAgo: number | null): InstagramTarget => ({
  accountId: 'a', conversationId: 'c', contactId: 'k', instagramAccountId: 'i', igUserId: '111', igsid: '222',
  accessTokenEnc: encrypt('test-only-ig-token'), scopes: ['instagram_business_basic', 'instagram_business_manage_messages'],
  lastCustomerAt: hoursAgo === null ? null : new Date(now.getTime() - hoursAgo * 3_600_000),
  adReferralAt: null,
});
const ctx = { sender: 'automated' as const, now };
const fetchMock = vi.fn();
const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

beforeEach(() => {
  for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v);
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('sendInstagramTypingOn', () => {
  it('sends typing_on once to the customer, with a short timeout and the token as a bearer header', async () => {
    fetchMock.mockResolvedValue(ok({ recipient_id: '222' }));
    expect(await sendInstagramTypingOn(target(1), ctx)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toMatch(/\/111\/messages$/);
    expect(JSON.parse(init.body)).toEqual({ recipient: { id: '222' }, sender_action: 'typing_on' });
    expect(init.headers.Authorization).toBe('Bearer test-only-ig-token');
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('is skipped outside the 24-hour window and while Instagram is off: no request', async () => {
    expect(await sendInstagramTypingOn(target(25), ctx)).toBe(false);
    expect(await sendInstagramTypingOn(target(null), ctx)).toBe(false);
    vi.stubEnv('INSTAGRAM_ENABLED', '');
    expect(await sendInstagramTypingOn(target(1), ctx)).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('swallows a Meta error or a network failure without retrying or logging', async () => {
    const spies = (['log', 'info', 'warn', 'error'] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: 'secret text', code: 10 } }), { status: 400 }));
    expect(await sendInstagramTypingOn(target(1), ctx)).toBe(false);
    fetchMock.mockRejectedValueOnce(new Error('network down'));
    expect(await sendInstagramTypingOn(target(1), ctx)).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });
});

describe("the AI agent's quick replies", () => {
  it('gets server-made payloads by position, never anything from the model', () => {
    expect(aiQuickReplies(['See prices', 'Book a visit', 'Talk to us'])).toEqual([
      { title: 'See prices', payload: 'ai-qr:1' },
      { title: 'Book a visit', payload: 'ai-qr:2' },
      { title: 'Talk to us', payload: 'ai-qr:3' },
    ]);
    expect(aiQuickReplies([])).toEqual([]);
    expect(aiQuickReplies(undefined)).toEqual([]);
    // A stored title that no longer fits sends the answer alone rather than failing it.
    expect(aiQuickReplies(['x'.repeat(21)])).toEqual([]);
  });

  it('ride on the answer as one message', async () => {
    fetchMock.mockResolvedValue(ok({ message_id: 'mid.1', recipient_id: '222' }));
    await sendInstagramChoices(target(1), 'It ships tomorrow.', aiQuickReplies(['See prices']), ctx);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).message).toEqual({
      text: 'It ships tomorrow.', quick_replies: [{ content_type: 'text', title: 'See prices', payload: 'ai-qr:1' }],
    });
  });
});
