import { NextResponse } from 'next/server';
import { toErrorResponse } from '@/lib/auth/account';
import { getT } from '@/lib/i18n/translate';

/** Every refusal WhatsApp Pay reports, with its HTTP status. Messages are Validation.payments.wp_<code>. */
const STATUS = {
  disabled: 404,
  invalid_request: 400,
  invalid_amount: 400,
  amount_too_large: 400,
  currency_not_supported: 400,
  invalid_items: 400,
  totals_mismatch: 400,
  invalid_message: 400,
  invalid_expiry: 400,
  invalid_config: 400,
  conversation_not_found: 404,
  number_not_found: 404,
  demo_workspace: 403,
  workspace_manual_blocked: 403,
  contact_blocked: 409,
  window_closed: 409,
  number_unavailable: 409,
  no_address: 409,
  not_whatsapp: 409,
  not_configured: 409,
  config_not_active: 409,
  razorpay_not_connected: 409,
  needs_shipping_address: 409,
  reference_conflict: 409,
  instrument_exists: 409,
  external_readonly: 409,
  shopify_cart: 409,
  config_not_found: 422,
  not_found: 404,
  not_cancellable: 409,
  payment_in_progress: 409,
  cancel_rejected: 409,
  cancel_uncertain: 409,
  provider_unavailable: 502,
} as const;

export type WhatsAppPayErrorCode = keyof typeof STATUS;
export const WHATSAPP_PAY_ERROR_CODES = Object.keys(STATUS) as WhatsAppPayErrorCode[];

export class WhatsAppPayError extends Error {
  readonly status: number;
  constructor(readonly code: WhatsAppPayErrorCode) {
    super(getT('Validation.payments')(`wp_${code}`));
    this.name = 'WhatsAppPayError';
    this.status = STATUS[code];
  }
}

/** WhatsAppPayError -> { error, code } with its status; anything else -> the generic account error response. */
export function payErrorResponse(error: unknown): NextResponse {
  if (error instanceof WhatsAppPayError) {
    return NextResponse.json({ error: error.message, code: error.code }, { status: error.status, headers: { 'Cache-Control': 'private, no-store' } });
  }
  return toErrorResponse(error);
}
