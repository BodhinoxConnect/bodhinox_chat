import { describe, expect, it } from 'vitest';
import { consentStatusV2Enabled, ConsentPolicyError, parseConsentPolicyInput } from './consent-events';
import { smsConsentTimes } from './import';

describe('consent policy (v1.1-i)', () => {
  it('is on only for exactly true', () => {
    for (const value of [undefined, '', 'TRUE', '1', ' true']) expect(consentStatusV2Enabled({ CONSENT_STATUS_V2_ENABLED: value })).toBe(false);
    expect(consentStatusV2Enabled({ CONSENT_STATUS_V2_ENABLED: 'true' })).toBe(true);
  });

  it('reads a strength and a trimmed label', () => {
    expect(parseConsentPolicyInput({ opt_out_blocks: 'all_automated', policy_version: ' 2027-01 ' })).toEqual({ opt_out_blocks: 'all_automated', policy_version: '2027-01' });
    for (const policy_version of ['', '  ', null, undefined])
      expect(parseConsentPolicyInput({ opt_out_blocks: 'marketing', policy_version })).toEqual({ opt_out_blocks: 'marketing', policy_version: null });
  });

  it.each([null, [], 'x', {}, { opt_out_blocks: 'none' }, { opt_out_blocks: 'marketing', policy_version: 3 },
    { opt_out_blocks: 'marketing', policy_version: 'x'.repeat(41) }, { opt_out_blocks: 'marketing', policy_version: 'a\u0000b' }])('refuses %j', (body) => {
    expect(() => parseConsentPolicyInput(body)).toThrow(ConsentPolicyError);
  });
});

it('reads an SMS consent cell as yes, no or nothing', () => {
  const now = new Date('2027-02-13T00:00:00Z'), at = now.toISOString();
  for (const cell of ['yes', ' Y ', 'TRUE', '1']) expect(smsConsentTimes(cell, now)).toEqual({ smsOptInAt: at, smsOptOutAt: null });
  for (const cell of ['no', 'N', 'false', '0']) expect(smsConsentTimes(cell, now)).toEqual({ smsOptInAt: null, smsOptOutAt: at });
  for (const cell of [undefined, '', 'maybe']) expect(smsConsentTimes(cell, now)).toEqual({ smsOptInAt: null, smsOptOutAt: null });
});
