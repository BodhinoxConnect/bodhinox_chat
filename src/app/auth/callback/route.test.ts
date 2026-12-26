import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({
  verifyValid: vi.fn(),
  recovery: vi.fn(),
  emailChange: vi.fn(),
  device: vi.fn(),
}));
vi.mock('@/lib/auth/device-trust', () => ({ deviceLinkStatus: mocks.device }));
vi.mock('@/lib/auth/service', () => ({
  isVerifyTokenValid: mocks.verifyValid,
  isRecoveryTokenValid: mocks.recovery,
  confirmEmailChange: mocks.emailChange,
}));
import { GET } from './route';
const token = 'a'.repeat(43);
beforeEach(() => {
  vi.clearAllMocks();
  mocks.verifyValid.mockResolvedValue(true);
  mocks.recovery.mockResolvedValue(true);
});
describe('one-time email callback', () => {
  it('keeps a device link in an HttpOnly cookie and asks for a click (v1.4-p); off, spent or mismatched it is invalid', async () => {
    const open = (purpose: string) => GET(new Request(`https://crm.test/auth/callback?token=${token}&purpose=${purpose}`));
    mocks.device.mockResolvedValue({ valid: true, action: 'approve' });
    expect((await open('device_approve')).headers.get('location')).toBe('/login?error=link_invalid');
    expect(mocks.device).not.toHaveBeenCalled();
    vi.stubEnv('LOGIN_DEVICE_ALERTS_ENABLED', 'true');
    try {
      const response = await open('device_approve');
      expect(response.status).toBe(303);
      expect(response.headers.get('location')).toBe('/device-approval?action=approve');
      expect(response.headers.get('set-cookie')).toMatch(new RegExp(`^bnx_device_link=${token};.*HttpOnly`));
      for (const [status, purpose] of [[{ valid: true, action: 'approve' }, 'device_block'], [{ valid: false }, 'device_block']] as const) {
        mocks.device.mockResolvedValue(status);
        const refused = await open(purpose);
        expect(refused.headers.get('location')).toBe('/login?error=link_invalid');
        expect(refused.headers.get('set-cookie')).toBeNull();
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it('sends a verify link to the password step with the token in an HttpOnly cookie, not a session', async () => {
    const response = await GET(
      new Request(
        `https://crm.test/auth/callback?token=${token}&purpose=verify&next=%2Fjoin%2Finvite`
      )
    );
    expect(mocks.verifyValid).toHaveBeenCalledWith(token);
    expect(response.headers.get('location')).toBe(
      '/verify-email?next=%2Fjoin%2Finvite'
    );
    const cookie = response.headers.get('set-cookie') ?? '';
    expect(cookie).toContain(`bnx_verify=${token}`);
    expect(cookie).toContain('HttpOnly');
    expect(cookie).not.toContain('bnx_access');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
  });
  it('refuses a spent or expired verify link without setting a cookie', async () => {
    mocks.verifyValid.mockResolvedValue(false);
    const response = await GET(
      new Request(`https://crm.test/auth/callback?token=${token}&purpose=verify`)
    );
    expect(response.headers.get('location')).toBe('/login?error=link_invalid');
    expect(response.headers.get('set-cookie')).toBeNull();
  });
  it('places reset proof in an HttpOnly cookie, then removes the secret from the URL', async () => {
    const response = await GET(
      new Request(`https://crm.test/auth/callback?token=${token}&purpose=reset`)
    );
    expect(response.headers.get('location')).toBe('/reset-password');
    expect(response.headers.get('set-cookie')).toContain('HttpOnly');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
  });
  it('rejects expired reset links and unsafe destinations', async () => {
    mocks.recovery.mockResolvedValue(false);
    expect(
      (
        await GET(
          new Request(
            `https://crm.test/auth/callback?token=${token}&purpose=reset`
          )
        )
      ).headers.get('location')
    ).toContain('link_invalid');
    const response = await GET(
      new Request(
        `https://crm.test/auth/callback?token=${token}&purpose=verify&next=%2F%2Fevil.test`
      )
    );
    expect(response.headers.get('location')).toBe(
      '/verify-email?next=%2Fdashboard'
    );
  });
  it('marks the reset page only for a link the phone app asked for; no other `next` reaches the address', async () => {
    const open = async (next: string) => (await GET(
      new Request(`https://crm.test/auth/callback?token=${token}&purpose=reset&next=${encodeURIComponent(next)}`)
    )).headers.get('location');
    expect(await open('/dashboard?from=app')).toBe('/reset-password?from=app');
    for (const next of ['/dashboard', '//evil.test?from=app', 'https://evil.test/?from=app'])
      expect(await open(next)).toBe('/reset-password');
  });
  it('confirms a new email and clears every browser credential', async () => {
    const response = await GET(
      new Request(
        `https://crm.test/auth/callback?token=${token}&purpose=change_email`
      )
    );
    expect(mocks.emailChange).toHaveBeenCalledWith(token);
    expect(response.headers.get('location')).toBe('/login?email_changed=1');
    expect(response.headers.get('set-cookie')).toContain('Max-Age=0');
  });
});
