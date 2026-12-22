// fix-c: only the admin's own answer ends the pending Google Sheets sign-in. Any site can open this address, and nothing here
// ever touches the session cookies. The state signing and checking are real; only the exchange is faked.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const h = vi.hoisted(() => ({ role: 'admin', signedIn: true, cookie: null as string | null, finish: vi.fn<(...args: unknown[]) => Promise<void>>(async () => undefined) }));

vi.mock('@/lib/auth/session', () => ({
  requireSession: async () => {
    if (!h.signedIn) throw new (await import('@/lib/auth/errors')).UnauthorizedError();
    return { userId: USER, accountId: ACCOUNT, role: h.role, sessionId: 's' };
  },
}));
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: (name: string) => (name === 'bx_gsheets_oauth' && h.cookie ? { value: h.cookie } : undefined) }),
}));
vi.mock('@/lib/integrations/google-sheets/connection', async (original) => ({
  ...(await original<typeof import('@/lib/integrations/google-sheets/connection')>()),
  finishSheetsConnect: h.finish,
}));

import { cookieNames } from '@/lib/auth/cookies';
import { signSheetsState, SheetsConnectionError } from '@/lib/integrations/google-sheets/connection';
import { GET } from './route';

const NONCE = 'n'.repeat(43);
const pending = (over: Record<string, unknown> = {}) => signSheetsState('test-only-secret', {
  nonce: NONCE, accountId: ACCOUNT, userId: USER, expiresAt: Date.now() + 60_000, verifier: 'v'.repeat(43), ...over,
});

/** The outcome in the redirect and the cookies it writes; never a session cookie. */
async function answer(query: string) {
  const res = await GET(new Request(`https://app.example.test/api/integrations/google-sheets/callback?${query}`));
  expect(res.status).toBe(303);
  const target = new URL(res.headers.get('location')!);
  expect(target.pathname).toBe('/settings');
  const cookies = res.headers.getSetCookie();
  const { access, refresh, csrf } = cookieNames();
  for (const name of [access, refresh, csrf]) expect(cookies.join()).not.toContain(name);
  return { outcome: target.searchParams.get('google_sheets'), cookies };
}
const ended = [expect.stringMatching(/^bx_gsheets_oauth=;.*Max-Age=0/i)];

beforeEach(() => {
  vi.unstubAllEnvs();
  vi.stubEnv('APP_URL', 'https://app.example.test');
  vi.stubEnv('GOOGLE_SHEETS_ENABLED', 'true');
  vi.stubEnv('GOOGLE_SHEETS_CLIENT_ID', 'client');
  vi.stubEnv('GOOGLE_SHEETS_CLIENT_SECRET', 'test-only-secret');
  Object.assign(h, { role: 'admin', signedIn: true, cookie: null });
  h.finish.mockReset().mockResolvedValue(undefined);
});

describe('Google Sheets callback', () => {
  it('a declined answer without a pending sign-in writes no cookie', async () => {
    expect(await answer('error=access_denied')).toEqual({ outcome: 'denied', cookies: [] });
  });

  it('a stray answer keeps the sign-in that is under way', async () => {
    h.cookie = pending();
    expect(await answer('error=access_denied')).toEqual({ outcome: 'denied', cookies: [] });
    expect(await answer('error=access_denied&state=made-up')).toEqual({ outcome: 'denied', cookies: [] });
    h.finish.mockRejectedValue(new Error('state'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await answer('code=abc&state=made-up')).toEqual({ outcome: 'save_failed', cookies: [] });
  });

  it("another person's or workspace's sign-in is left alone", async () => {
    for (const over of [{ userId: ACCOUNT }, { accountId: USER }, { expiresAt: Date.now() - 1 }]) {
      h.cookie = pending(over);
      expect(await answer(`error=access_denied&state=${NONCE}`)).toEqual({ outcome: 'denied', cookies: [] });
    }
  });

  it('the own answer ends the sign-in, declined, completed or failed', async () => {
    h.cookie = pending();
    expect(await answer(`error=access_denied&state=${NONCE}`)).toEqual({ outcome: 'denied', cookies: ended });
    expect(h.finish).not.toHaveBeenCalled();
    expect(await answer(`code=abc&state=${NONCE}`)).toEqual({ outcome: 'connected', cookies: ended });
    expect(h.finish).toHaveBeenCalledWith(expect.objectContaining({ accountId: ACCOUNT, userId: USER }), { code: 'abc', state: NONCE, cookie: h.cookie });
    h.finish.mockRejectedValue(new SheetsConnectionError('missing_scopes'));
    expect(await answer(`code=abc&state=${NONCE}`)).toEqual({ outcome: 'missing_scopes', cookies: ended });
    h.finish.mockRejectedValue(new Error('db down'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await answer(`code=abc&state=${NONCE}`)).toEqual({ outcome: 'save_failed', cookies: ended });
  });

  it('signed out, not allowed or not configured writes no cookie', async () => {
    h.cookie = pending();
    const own = `code=abc&state=${NONCE}`;
    h.signedIn = false;
    expect(await answer(own)).toEqual({ outcome: 'signed_out', cookies: [] });
    h.signedIn = true;
    h.role = 'agent';
    expect(await answer(own)).toEqual({ outcome: 'forbidden', cookies: [] });
    h.role = 'admin';
    vi.stubEnv('GOOGLE_SHEETS_ENABLED', '');
    expect(await answer(own)).toEqual({ outcome: 'not_enabled', cookies: [] });
    expect(h.finish).not.toHaveBeenCalled();
  });
});
