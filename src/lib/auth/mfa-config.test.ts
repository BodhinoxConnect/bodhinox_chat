import { describe, expect, it } from 'vitest';
import { emailCodesAvailable, mfaTeamEnforcementEnabled } from './mfa-config';

describe('two-step login switch and email codes (v1.4-q)', () => {
  it('is on only for exactly "true"', () => {
    expect(mfaTeamEnforcementEnabled({ MFA_TEAM_ENFORCEMENT_ENABLED: 'true' })).toBe(true);
    for (const value of [undefined, '', 'false', '1', 'TRUE', ' true'])
      expect(mfaTeamEnforcementEnabled({ MFA_TEAM_ENFORCEMENT_ENABLED: value })).toBe(false);
  });
  it('needs outgoing email, a sender and the key for codes by email', () => {
    const env = { SMTP_URL: 'smtp://mail.test', AUTH_EMAIL_FROM: 'crm@example.test', AUTH_MFA_ENCRYPTION_KEY: 'a'.repeat(64) };
    expect(emailCodesAvailable(env)).toBe(true);
    for (const name of Object.keys(env)) expect(emailCodesAvailable({ ...env, [name]: undefined }), name).toBe(false);
    expect(emailCodesAvailable({ ...env, AUTH_MFA_ENCRYPTION_KEY: 'short' })).toBe(false);
  });
});
