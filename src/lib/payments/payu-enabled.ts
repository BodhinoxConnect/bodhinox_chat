/**
 * PAYU_ENABLED (v1.5-h): PayU as a second payment-link provider. Off by default; set it on web and worker together.
 *
 * While off: the PayU settings GET answers { enabled: false } and the card is hidden; settings PUT/DELETE, the PayU
 * webhook route and choosing PayU as the default answer 404; the provider resolver and the readiness checks ignore
 * PayU rows, so new links go to Razorpay exactly as before; the reconcile sweep skips PayU links; the integration health list leaves PayU out; a queued
 * payments.payu_event job marks its receipt processed and changes nothing else. No server imports here.
 */
export function payuEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.PAYU_ENABLED?.trim() === 'true';
}

/** The payment-link providers the switch allows: Razorpay, and PayU while PAYU_ENABLED is on. For SQL readiness checks. */
export function enabledLinkProviderNames(env: Record<string, string | undefined> = process.env): ('razorpay' | 'payu')[] {
  return payuEnabled(env) ? ['razorpay', 'payu'] : ['razorpay'];
}
