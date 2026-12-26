/**
 * Backlog 348: the "Payment failed" and "Refund completed" triggers and webhook events, off unless
 * PAYMENT_EVENT_TRIGGERS_ENABLED is exactly "true" (web and worker; docs/release/feature-flags.md). Server only: the
 * browser reads it from GET /api/account/channels (paymentEvents).
 *
 * While it is off the pickers hide them, the APIs refuse them, the gateway's payment.failed is ignored, and an event
 * the database recorded (refund.completed) ends in its dispatch job without starting or sending anything.
 */
export function paymentEventTriggersEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.PAYMENT_EVENT_TRIGGERS_ENABLED?.trim() === 'true';
}

const PAYMENT_EVENT_TRIGGERS: readonly string[] = ['payment_failed', 'refund_completed'];

/** One of the two triggers behind the switch. */
export const isPaymentEventTrigger = (trigger: unknown): boolean =>
  typeof trigger === 'string' && PAYMENT_EVENT_TRIGGERS.includes(trigger);

/** One of the two events behind the switch (also their outbound webhook names). */
export const isPaymentSwitchEvent = (event: unknown): boolean =>
  typeof event === 'string' && isPaymentEventTrigger(event.replace('.', '_'));
