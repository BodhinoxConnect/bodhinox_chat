/**
 * The WhatsApp Pay switch (v2.1-a). Default off: with it off every
 * /api/payments/whatsapp-pay route answers 404 and the inbox dialog and
 * settings show exactly what they did before. No server-only imports here:
 * the browser reads whatsappPayUiEnabled() from this file.
 */

/** Server switch: WHATSAPP_PAY_ENABLED is exactly 'true' (after trimming). */
export function whatsappPayEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return (env.WHATSAPP_PAY_ENABLED ?? '').trim() === 'true';
}

/** Browser switch: the build variable NEXT_PUBLIC_WHATSAPP_PAY_ENABLED, inlined at build time. */
export function whatsappPayUiEnabled(): boolean {
  return process.env.NEXT_PUBLIC_WHATSAPP_PAY_ENABLED === 'true';
}
