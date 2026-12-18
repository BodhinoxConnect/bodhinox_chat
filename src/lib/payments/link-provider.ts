import {
  cancelPaymentLink, createPaymentLink, fetchPayment, fetchPaymentLink, fetchPaymentLinkByReference, isCaptured,
  PAYMENT_ID, RazorpayError, type CreatePaymentLinkResult, type RazorpayLinkPayment, type RazorpayPaymentLink, type RejectReason,
} from './razorpay';
import { cancelPayuLink, createPayuLink, fetchPayuLink, fetchPayuLinkByReference, PAYU_PAYMENT_ID, PayuError, type PayuSecrets } from './payu';
import type { RazorpaySecrets } from './providers';

/**
 * The payment-link provider interface (v1.5-h). links.ts, settle.ts and the sweep pick the adapter by the
 * link row's own provider, so the link state machine is the same for both. razorpay.ts is not changed: its
 * adapter wraps the existing functions.
 */

export type LinkProviderName = 'razorpay' | 'payu';
export const LINK_PROVIDERS: readonly LinkProviderName[] = ['razorpay', 'payu'];
export const isLinkProviderName = (value: unknown): value is LinkProviderName => value === 'razorpay' || value === 'payu';

/** The general link shape. Its id is the provider link id; for PayU that is the invoiceNumber, which equals our reference_id. */
export type ProviderLink = RazorpayPaymentLink;

export type LinkSecrets = ({ provider: 'razorpay' } & RazorpaySecrets) | ({ provider: 'payu' } & PayuSecrets);

export interface ProviderCreateArgs {
  amountMinor: number;
  currency: string;
  description?: string;
  referenceId: string;
  expireBy?: Date;
  /** Razorpay only: PayU POSTs to its redirect URLs and our done pages are GET-only, so PayU shows its own receipt. */
  callbackUrl?: string;
}

export interface ProviderPayment {
  id: string;
  status: 'captured' | 'authorized' | 'failed' | 'other';
  amountMinor: number;
  currency: string;
  method: string | null;
  /** Unix seconds. */
  createdAt: number | null;
  amountRefundedMinor: number;
}

export interface LinkProvider {
  /** The provider payment ids this provider's links carry. */
  paymentIdPattern: RegExp;
  create(s: LinkSecrets, args: ProviderCreateArgs): Promise<CreatePaymentLinkResult>;
  fetch(s: LinkSecrets, row: { provider_link_id: string | null; reference_id: string }): Promise<ProviderLink>;
  fetchByReference(s: LinkSecrets, referenceId: string): Promise<ProviderLink | null>;
  cancel(s: LinkSecrets, row: { provider_link_id: string | null; reference_id: string }): Promise<ProviderLink>;
  /** The authoritative state of one payment the fetched link listed. */
  payment(s: LinkSecrets, entry: RazorpayLinkPayment): Promise<ProviderPayment>;
}

function razorpaySecrets(s: LinkSecrets): RazorpaySecrets {
  if (s.provider !== 'razorpay') throw new RazorpayError('auth', null);
  return s;
}

function payuSecrets(s: LinkSecrets): PayuSecrets {
  if (s.provider !== 'payu') throw new PayuError('auth', null);
  return s;
}

const creds = (s: LinkSecrets) => {
  const r = razorpaySecrets(s);
  return { keyId: r.keyId, keySecret: r.keySecret };
};

const razorpay: LinkProvider = {
  paymentIdPattern: PAYMENT_ID,
  create: async (s, args) => createPaymentLink({ ...creds(s), ...args }),
  fetch: async (s, row) => {
    if (!row.provider_link_id) throw new RazorpayError('invalid_request', null);
    return fetchPaymentLink({ ...creds(s), id: row.provider_link_id });
  },
  fetchByReference: async (s, referenceId) => fetchPaymentLinkByReference({ ...creds(s), referenceId }),
  cancel: async (s, row) => {
    if (!row.provider_link_id) throw new RazorpayError('invalid_request', null);
    return cancelPaymentLink({ ...creds(s), id: row.provider_link_id });
  },
  async payment(s, entry) {
    const p = await fetchPayment({ ...creds(s), id: entry.paymentId });
    return {
      id: p.id, status: isCaptured(p) ? 'captured' : p.status === 'authorized' ? 'authorized' : p.status === 'failed' ? 'failed' : 'other',
      amountMinor: p.amountMinor, currency: p.currency, method: p.method, createdAt: p.createdAt, amountRefundedMinor: p.amountRefundedMinor,
    };
  },
};

const payu: LinkProvider = {
  paymentIdPattern: PAYU_PAYMENT_ID,
  // No callbackUrl (see ProviderCreateArgs) and no customer details.
  create: async (s, { amountMinor, currency, description, referenceId, expireBy }) =>
    createPayuLink(payuSecrets(s), { amountMinor, currency, description, referenceId, expireBy }),
  fetch: async (s, row) => fetchPayuLink(payuSecrets(s), row.provider_link_id ?? row.reference_id),
  fetchByReference: async (s, referenceId) => fetchPayuLinkByReference(payuSecrets(s), referenceId),
  cancel: async (s, row) => cancelPayuLink(payuSecrets(s), row.provider_link_id ?? row.reference_id),
  // The transactions call that fetch() made is the authoritative server-to-server read (tenant OAuth credentials).
  async payment(s, entry) {
    payuSecrets(s);
    if (!PAYU_PAYMENT_ID.test(entry.paymentId)) throw new PayuError('invalid_request', null);
    return {
      id: entry.paymentId,
      status: entry.status === 'captured' ? 'captured' : entry.status === 'failed' ? 'failed' : 'other',
      amountMinor: entry.amountMinor, currency: 'INR', method: null, createdAt: null, amountRefundedMinor: 0,
    };
  },
};

export function linkProvider(name: LinkProviderName): LinkProvider {
  return name === 'payu' ? payu : razorpay;
}

/** The provider refusal behind an error (Razorpay or PayU), or null for anything else. */
export function providerFailure(error: unknown): { reason: RejectReason | 'unknown'; httpStatus: number | null } | null {
  if (error instanceof RazorpayError || error instanceof PayuError) return { reason: error.reason, httpStatus: error.httpStatus };
  return null;
}
