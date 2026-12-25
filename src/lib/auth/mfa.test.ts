import { randomBytes } from 'node:crypto';
import { generate, generateSecret } from 'otplib';
import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ query: vi.fn(), execute: vi.fn(), transaction: vi.fn() }));
vi.mock('@/lib/db/prisma', () => ({ getAuthPrisma: () => ({ $transaction: mocks.transaction }) }));
import { checkMfa, decryptMfaSecret, encryptMfaSecret, mfaTransaction } from './mfa';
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
  const factor = (kind: 'totp' | 'email' | 'whatsapp', hashes: string[] = []) =>
    mocks.query.mockResolvedValue([
      { id: 'f', user_id: 'user', kind, secret_encrypted: '', verified_at: new Date(), last_used_step: null, recovery_hashes: hashes, whatsapp_phone: null },
    ]);
  it('needs no code without a factor, and says which kind of code is missing', async () => {
    mocks.query.mockResolvedValue([]);
    expect(await checkMfa(tx, 'user')).toBe(false);
    for (const kind of ['totp', 'email', 'whatsapp'] as const) {
      factor(kind);
      await expect(checkMfa(tx, 'user')).rejects.toMatchObject({ code: 'mfa_required', status: 401, method: kind, userId: 'user' });
    }
  });
  it('a WhatsApp factor without a number (removed by the workspace) refuses any six digits; a recovery code works (v1.4-r)', async () => {
    const recovery = 'ABCDEF0123456789ABCDE';
    factor('whatsapp', [hashToken(recovery)]);
    await expect(checkMfa(tx, 'user', '123456')).rejects.toMatchObject({ code: 'mfa_invalid' });
    expect(mocks.query).toHaveBeenCalledTimes(1);
    expect(await checkMfa(tx, 'user', recovery)).toBe(true);
  });
  it('a proven mailbox replaces a code by email only', async () => {
    factor('email');
    expect(await checkMfa(tx, 'user', undefined, { emailProven: true })).toBe(true);
    for (const kind of ['totp', 'whatsapp'] as const) {
      factor(kind);
      await expect(checkMfa(tx, 'user', undefined, { emailProven: true })).rejects.toMatchObject({ code: 'mfa_required', method: kind });
    }
  });
  it('checks six digits of an email factor against its emailed code, never as an authenticator; recovery codes still work', async () => {
    const recovery = 'ABCDEF0123456789ABCDE';
    factor('email', [hashToken(recovery)]);
    const [stored] = await mocks.query();
    mocks.query.mockResolvedValueOnce([stored]).mockResolvedValueOnce([]);
    // An empty secret would throw if it were ever decrypted.
    await expect(checkMfa(tx, 'user', '123456')).rejects.toMatchObject({ code: 'mfa_invalid' });
    expect(await checkMfa(tx, 'user', recovery)).toBe(true);
  });
  it('commits only for a wrong emailed code, so its try stays counted; every other refusal rolls back', async () => {
    const outcome: string[] = [];
    mocks.transaction.mockImplementation(async (work: (t: unknown) => Promise<unknown>) => {
      try {
        const value = await work(tx);
        outcome.push('commit');
        return value;
      } catch (error) {
        outcome.push('rollback');
        throw error;
      }
    });
    factor('email');
    const [stored] = await mocks.query();
    mocks.query.mockResolvedValueOnce([stored]).mockResolvedValueOnce([{ id: 'c', code_hash: '0'.repeat(64) }]);
    await expect(mfaTransaction((t) => checkMfa(t, 'user', '123456'))).rejects.toMatchObject({ code: 'mfa_invalid', status: 401 });
    await expect(mfaTransaction((t) => checkMfa(t, 'user', 'WRONG-RECOVERY'))).rejects.toMatchObject({ code: 'mfa_invalid' });
    await expect(mfaTransaction((t) => checkMfa(t, 'user'))).rejects.toMatchObject({ code: 'mfa_required' });
    expect(await mfaTransaction(async () => 'done')).toBe('done');
    expect(outcome).toEqual(['commit', 'rollback', 'rollback', 'commit']);
  });
});
