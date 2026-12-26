/**
 * The phone company, played by a test (ca3-b). Only ever passed in: no setting chooses it and no production file imports it
 * (plivo.test.ts checks that). `applications` is keyed by `<sub-account id>/<application id>`, `numbers` by the digits.
 */
import type { KycStatus, NumberProvider, ProviderFailure } from './provider';

export interface FakeProvider extends NumberProvider {
  applications: Map<string, KycStatus | ProviderFailure>;
  /** The sub-account that holds the number, null for our main account. */
  numbers: Map<string, string | null | ProviderFailure>;
  /** What was asked, in order: `kyc` or the number. */
  asked: string[];
}

export function fakeProvider(): FakeProvider {
  const applications: FakeProvider['applications'] = new Map(), numbers: FakeProvider['numbers'] = new Map(), asked: string[] = [];
  return {
    applications, numbers, asked,
    async kyc(subaccountId, complianceId) {
      asked.push('kyc');
      const found = applications.get(`${subaccountId}/${complianceId}`);
      if (found === undefined) return 'not_found';
      return typeof found === 'string' ? { status: found } : found;
    },
    async number(phone) {
      asked.push(phone);
      const found = numbers.get(phone);
      if (found === undefined) return 'not_ours';
      return found === null || typeof found === 'string' ? { subaccountId: found } : found;
    },
  };
}
