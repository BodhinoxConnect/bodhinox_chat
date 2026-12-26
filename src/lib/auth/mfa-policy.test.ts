import { describe, expect, it, vi } from 'vitest';
vi.mock('@/lib/db/prisma', () => ({ getAuthPrisma: vi.fn() }));
import { decideMfaPolicy, loosensMfa, mfaPolicyFor } from './mfa-policy';

const now = Date.parse('2027-02-21T10:00:00Z');
const later = new Date(now + 1000), earlier = new Date(now - 1000);
const decide = (over: Partial<Parameters<typeof decideMfaPolicy>[0]>) =>
  decideMfaPolicy({ switchOn: true, required: true, from: earlier, allowEmail: true, method: null, now, ...over });

describe('the workspace rule for two-step login (v1.4-q)', () => {
  it.each([
    ['switch off', { switchOn: false }, { required: false, enrollmentOnly: false, dueAt: null }],
    ['not required', { required: false }, { required: false, enrollmentOnly: false, dueAt: null }],
    ['inside the grace', { from: later }, { required: true, satisfied: false, enrollmentOnly: false, dueAt: later }],
    ['grace over', {}, { satisfied: false, enrollmentOnly: true, dueAt: null }],
    ['grace ends this moment', { from: new Date(now) }, { enrollmentOnly: true, dueAt: null }],
    ['no grace stored', { from: null }, { enrollmentOnly: true, dueAt: null }],
    ['authenticator', { method: 'totp' as const }, { satisfied: true, enrollmentOnly: false, dueAt: null }],
    ['authenticator, app only', { method: 'totp' as const, allowEmail: false }, { satisfied: true, enrollmentOnly: false }],
    ['codes on WhatsApp', { method: 'whatsapp' as const }, { satisfied: true, enrollmentOnly: false, dueAt: null }],
    ['codes on WhatsApp, app only', { method: 'whatsapp' as const, allowEmail: false }, { satisfied: false, enrollmentOnly: true }],
    ['codes by SMS', { method: 'sms' as const }, { satisfied: true, enrollmentOnly: false, dueAt: null, allowSms: true }],
    ['codes by SMS, refused by the owner', { method: 'sms' as const, allowSms: false }, { satisfied: false, enrollmentOnly: true }],
    ['codes by SMS, app only', { method: 'sms' as const, allowEmail: false, allowSms: true }, { satisfied: false, enrollmentOnly: true }],
    ['codes on WhatsApp, SMS refused', { method: 'whatsapp' as const, allowSms: false }, { satisfied: true, enrollmentOnly: false }],
    ['email codes', { method: 'email' as const }, { satisfied: true, enrollmentOnly: false, dueAt: null }],
    ['email codes, app only', { method: 'email' as const, allowEmail: false }, { satisfied: false, enrollmentOnly: true }],
    ['email codes, app only, in the grace', { method: 'email' as const, allowEmail: false, from: later }, { enrollmentOnly: false, dueAt: later }],
  ])('%s', (_name, over, expected) => {
    expect(decide(over)).toMatchObject(expected);
  });
  it('asks the owner for a code only when the rule gets looser', () => {
    const strict = { requireMfa: true, allowEmail: false }, withEmail = { requireMfa: true, allowEmail: true };
    expect(loosensMfa(withEmail, { requireMfa: false, allowEmail: true })).toBe(true);
    expect(loosensMfa(strict, withEmail)).toBe(true);
    expect(loosensMfa(withEmail, strict)).toBe(false);
    expect(loosensMfa({ requireMfa: false, allowEmail: true }, withEmail)).toBe(false);
    expect(loosensMfa(withEmail, withEmail)).toBe(false);
    // SMS (v2.3-c): allowing it again is looser, refusing it or not naming it is not.
    expect(loosensMfa({ ...withEmail, allowSms: false }, { ...withEmail, allowSms: true })).toBe(true);
    expect(loosensMfa({ ...withEmail, allowSms: true }, { ...withEmail, allowSms: false })).toBe(false);
    expect(loosensMfa({ ...withEmail, allowSms: false }, withEmail)).toBe(false);
  });
  it('runs no query while the switch is off', async () => {
    vi.stubEnv('MFA_TEAM_ENFORCEMENT_ENABLED', '');
    const query = vi.fn();
    expect(await mfaPolicyFor({ $queryRaw: query } as never, 'u', 'a')).toMatchObject({ required: false, enrollmentOnly: false, dueAt: null });
    expect(query).not.toHaveBeenCalled();
    vi.unstubAllEnvs();
  });
});
