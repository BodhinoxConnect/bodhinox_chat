import { randomBytes } from 'node:crypto';
import { generate, generateSecret } from 'otplib';
import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ query: vi.fn(), execute: vi.fn(), direct: vi.fn() }));
vi.mock('@/lib/db/prisma', () => ({ getAuthPrisma: () => ({ $queryRaw: mocks.direct }) }));
import { checkMfa, decryptMfaSecret, encryptMfaSecret } from './mfa';
import { hashToken } from './csrf';
beforeEach(() => {
  vi.clearAllMocks();
  process.env.AUTH_MFA_ENCRYPTION_KEY = randomBytes(32).toString('hex');
});
describe('MFA factor protection', () => {
  it('encrypts TOTP secrets with authenticated independent nonces and rejects tampering', () => {
    const secret = generateSecret();
    const first = encryptMfaSecret(secret),
      second = encryptMfaSecret(secret);
    expect(first).not.toContain(secret);
    expect(first).not.toBe(second);
    expect(decryptMfaSecret(first)).toBe(secret);
    const parts = first.split(':');
    parts[1] = `${parts[1].startsWith('a') ? 'b' : 'a'}${parts[1].slice(1)}`;
    expect(() => decryptMfaSecret(parts.join(':'))).toThrow();
  });
  it('rejects reused TOTP time steps', async () => {
    const secret = generateSecret(),
      step = Math.floor(Date.now() / 30000);
    const factor = {
      id: '00000000-0000-4000-8000-000000000001',
      secret_encrypted: encryptMfaSecret(secret),
      verified_at: new Date(),
      recovery_hashes: [],
      last_used_step: BigInt(step),
    };
    mocks.query.mockResolvedValue([factor]);
    await expect(
      checkMfa(
        { $queryRaw: mocks.query, $executeRaw: mocks.execute } as never,
        'user',
        await generate({ secret })
      )
    ).rejects.toThrow('already used');
    expect(mocks.execute).not.toHaveBeenCalled();
  });
  it('matches recovery hashes and atomically removes the consumed digest', async () => {
    const code = 'ABCDEF0123456789ABCDE';
    mocks.query.mockResolvedValue([
      {
        id: 'id',
        secret_encrypted: '',
        verified_at: new Date(),
        last_used_step: null,
        recovery_hashes: [hashToken(code)],
      },
    ]);
    expect(
      await checkMfa(
        { $queryRaw: mocks.query, $executeRaw: mocks.execute } as never,
        'user',
        code.toLowerCase()
      )
    ).toBe(true);
    expect(mocks.execute.mock.calls[0][0].join('?')).toContain('array_remove');
    expect(mocks.execute.mock.calls[0]).toContain(hashToken(code));
    expect(mocks.execute.mock.calls[0]).not.toContain(code);
  });
  // v1.4-q
  const tx = { $queryRaw: mocks.query, $executeRaw: mocks.execute } as never;
  const factor = (kind: 'totp' | 'email', hashes: string[] = []) =>
    mocks.query.mockResolvedValue([
      { id: 'f', user_id: 'user', kind, secret_encrypted: '', verified_at: new Date(), last_used_step: null, recovery_hashes: hashes },
    ]);
  it('needs no code without a factor, and says which kind of code is missing', async () => {
    mocks.query.mockResolvedValue([]);
    expect(await checkMfa(tx, 'user')).toBe(false);
    for (const kind of ['totp', 'email'] as const) {
      factor(kind);
      await expect(checkMfa(tx, 'user')).rejects.toMatchObject({ code: 'mfa_required', status: 401, method: kind, userId: 'user' });
    }
  });
  it('a proven mailbox replaces a code by email only', async () => {
    factor('email');
    expect(await checkMfa(tx, 'user', undefined, { emailProven: true })).toBe(true);
    factor('totp');
    await expect(checkMfa(tx, 'user', undefined, { emailProven: true })).rejects.toMatchObject({ code: 'mfa_required' });
  });
  it('checks six digits of an email factor against its emailed code, never as an authenticator; recovery codes still work', async () => {
    const recovery = 'ABCDEF0123456789ABCDE';
    factor('email', [hashToken(recovery)]);
    mocks.direct.mockResolvedValue([]);
    // An empty secret would throw if it were ever decrypted.
    await expect(checkMfa(tx, 'user', '123456')).rejects.toMatchObject({ code: 'mfa_invalid' });
    expect(mocks.direct).toHaveBeenCalledTimes(1);
    expect(await checkMfa(tx, 'user', recovery)).toBe(true);
    expect(mocks.direct).toHaveBeenCalledTimes(1);
  });
});
