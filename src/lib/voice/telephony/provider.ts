/**
 * What we ask the phone company about a number for an outside workspace (ca3-b): two reads, nothing that costs money or changes anything
 * there. plivo.ts is the real one, fake-provider.ts the one of the tests.
 */
import type { ProviderCheckError } from '@/lib/voice/provider-check';

export const KYC_STATUSES = ['draft', 'submitted', 'accepted', 'rejected', 'suspended', 'expired'] as const;
export type KycStatus = (typeof KYC_STATUSES)[number];
/** No answer that says anything. Never read it as "not accepted" or "not ours". */
export interface ProviderFailure { error: ProviderCheckError }

export interface NumberProvider {
  /** The state of an application. 'not_found': there is no such application for this sub-account. */
  kyc(subaccountId: string, complianceId: string): Promise<{ status: KycStatus } | 'not_found' | ProviderFailure>;
  /** Who holds a number (digits with the country code); null is our main account. 'not_ours': the number is not in our account at all. */
  number(phone: string): Promise<{ subaccountId: string | null } | 'not_ours' | ProviderFailure>;
}
