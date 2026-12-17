import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
vi.mock('@/lib/db/prisma', () => ({ getAuthPrisma: () => ({ $queryRaw: async () => { throw new Error('down'); } }) }));
import { checkCrmState, claimCrmState, CRM_STATE_TTL_MS, newCrmState, pkceChallenge, signCrmState } from './oauth-state';

const OWNER = { accountId: 'a1', userId: 'u1', sessionId: 's1', provider: 'hubspot' as const };
const NOW = 1_800_000_000_000;
describe('CRM sign-in state', () => {
  const state = newCrmState(OWNER, NOW), cookie = signCrmState('secret', state);
  const check = (over: Partial<{ secret: string; cookie: string | null; returned: string; owner: Parameters<typeof checkCrmState>[3]; now: number }> = {}) =>
    checkCrmState(over.secret ?? 'secret', over.cookie === undefined ? cookie : over.cookie, over.returned ?? state.nonce, over.owner ?? OWNER, over.now ?? NOW);
  it('accepts its own state', () => { expect(check()).toEqual(state); });
  it.each([{ accountId: 'a2' }, { userId: 'u2' }, { sessionId: 's2' }, { provider: 'zoho' as const }])('refuses another %j', (over) => {
    expect(check({ owner: { ...OWNER, ...over } })).toBeNull();
  });
  it('refuses a tampered, foreign, missing, mismatched or expired one', () => {
    const [body, mac] = cookie.split('.');
    const forged = Buffer.from(Buffer.from(body, 'base64url').toString().replace('a1', 'a2')).toString('base64url');
    expect(check({ cookie: `${forged}.${mac}`, owner: { ...OWNER, accountId: 'a2' } })).toBeNull();
    expect(check({ secret: 'other' })).toBeNull();
    expect(check({ cookie: null })).toBeNull();
    expect(check({ cookie: 'x' })).toBeNull();
    expect(check({ cookie: `${cookie}.x` })).toBeNull();
    expect(check({ returned: newCrmState(OWNER, NOW).nonce })).toBeNull();
    expect(check({ returned: '' })).toBeNull();
    expect(check({ now: NOW + CRM_STATE_TTL_MS + 1 })).toBeNull();
  });
  it('carries the choices made before signing in, and refuses changed ones', () => {
    const chosen = { ...state, options: { environment: 'sandbox', create_as: 'lead' } }, signed = signCrmState('secret', chosen);
    expect(check({ cookie: signed })).toEqual(chosen);
    const [body, mac] = signed.split('.');
    const forged = Buffer.from(Buffer.from(body, 'base64url').toString().replaceAll('sandbox', 'production')).toString('base64url');
    expect(check({ cookie: `${forged}.${mac}` })).toBeNull();
    expect(check()).not.toHaveProperty('options');
  });
  it('makes an S256 challenge', () => {
    expect(pkceChallenge(state.verifier)).toBe(createHash('sha256').update(state.verifier).digest('base64url'));
    expect(state.verifier.length).toBeGreaterThanOrEqual(43);
  });
  it('refuses when the database cannot say whether the state was used', async () => { expect(await claimCrmState('n')).toBe(false); });
});
