import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// v1.4-p: Google sign-in keeps the browser's device cookie the way password sign-in does (device-http.test.ts).
const h = vi.hoisted(() => ({ flow: vi.fn(), signIn: vi.fn(), mfa: vi.fn() }));
vi.mock('./google-oidc', async (original) => ({
  ...(await original<typeof import('./google-oidc')>()),
  completeGoogleFlow: h.flow,
  signInWithGoogle: h.signIn,
  completeGooglePendingMfa: h.mfa,
}));
vi.mock('./service', () => ({ enforceAuthRateLimit: vi.fn() }));

import { DeviceApprovalRequiredError } from './device-trust';
import { IpNotAllowedError } from './ip-allowlist';
import { handleGoogleCallback, handleGoogleMfa } from './google-http';
import { googleConfig, googleCookieNames, sealCookie } from './google-oidc';

const ORIGIN = 'https://crm.test';
const DEVICE = 'd'.repeat(43), CSRF = 'c'.repeat(43);
const session = { accessToken: 'a', refreshToken: 'r', csrfToken: 'c', expiresAt: new Date(Date.now() + 60_000), sessionId: 's' };
const callback = () => {
  const flow = sealCookie('flow', { mode: 'signin', next: '/', invite: null }, 600, googleConfig()!);
  return handleGoogleCallback(new Request(`${ORIGIN}/api/auth/google/callback?code=x&state=y`, {
    headers: { cookie: `${googleCookieNames().flow}=${flow}; bnx_device=${DEVICE}` },
  }));
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('APP_URL', ORIGIN);
  vi.stubEnv('GOOGLE_CLIENT_ID', 'test-client');
  vi.stubEnv('GOOGLE_CLIENT_SECRET', 'test-only-secret');
  vi.stubEnv('LOGIN_DEVICE_ALERTS_ENABLED', 'true');
  h.flow.mockResolvedValue({});
});
afterEach(() => vi.unstubAllEnvs());

it('passes the browser on and stores its device cookie after signing in', async () => {
  h.signIn.mockResolvedValue({ kind: 'session', joinedInvite: false, session: { ...session, deviceToken: DEVICE } });
  const response = await callback();
  expect(h.signIn.mock.calls[0][3].client).toMatchObject({ deviceToken: DEVICE });
  expect(response.cookies.get('bnx_device')).toMatchObject({ value: DEVICE, httpOnly: true });
});

it('a device that needs approval goes back to sign-in with its cookie and no session, also after the second step', async () => {
  h.signIn.mockRejectedValue(new DeviceApprovalRequiredError(DEVICE));
  const response = await callback();
  expect(response.headers.get('location')).toContain('/login?error=device_approval_required');
  expect(response.cookies.getAll().filter((cookie) => cookie.value).map((cookie) => cookie.name)).toEqual(['bnx_device']);

  h.mfa.mockRejectedValue(new DeviceApprovalRequiredError(DEVICE));
  const refused = await handleGoogleMfa(new Request(`${ORIGIN}/api/auth/google/callback`, {
    method: 'POST',
    headers: { origin: ORIGIN, 'content-type': 'application/json', 'x-csrf-token': CSRF, cookie: `bnx_csrf=${CSRF}` },
    body: JSON.stringify({ mfaCode: '123456' }),
  }));
  expect(refused.status).toBe(403);
  expect((await refused.json()).error.code).toBe('device_approval_required');
  expect(refused.cookies.get('bnx_device')?.value).toBe(DEVICE);
});

it('an address the workspace does not allow (v1.4-s) goes back to sign-in with that reason and no session', async () => {
  h.signIn.mockRejectedValue(new IpNotAllowedError());
  const response = await callback();
  expect(response.headers.get('location')).toContain('/login?error=ip_not_allowed');
  expect(response.cookies.getAll().filter((cookie) => cookie.value)).toEqual([]);
});

it('is as before with the switch off', async () => {
  vi.stubEnv('LOGIN_DEVICE_ALERTS_ENABLED', '');
  h.signIn.mockResolvedValue({ kind: 'session', joinedInvite: false, session });
  const response = await callback();
  expect(h.signIn.mock.calls[0][3]).not.toHaveProperty('client');
  expect(response.cookies.get('bnx_device')).toBeUndefined();
});
