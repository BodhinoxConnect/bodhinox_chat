/**
 * WhatsApp calling switch (v2.0-a). Off unless exactly "true".
 *
 * WHATSAPP_CALLING_ENABLED (web and worker): stores `calls` webhooks, runs the ringing sweep and serves
 * the per-number calling route. NEXT_PUBLIC_WHATSAPP_CALLING_ENABLED (build): shows the settings row.
 * With both unset every existing path behaves exactly as before.
 *
 * v2.0-c: WHATSAPP_CALLING_OUTBOUND_ENABLED (web and worker) with its browser mirror adds call permissions and
 * calling the customer. It does nothing unless calling itself is on.
 *
 * left-a: WHATSAPP_CALL_HOURS_ENABLED (web and worker) with its browser mirror adds calling hours, the missed-call
 * message and the call button in templates. It does nothing unless calling itself is on.
 */
export const CALLS_WEBHOOK_FIELD = 'calls';

export function callingEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.WHATSAPP_CALLING_ENABLED === 'true';
}

/** Browser mirror; Next inlines the literal process.env.NEXT_PUBLIC_ name at build. */
export function callingPublicEnabled(): boolean {
  return process.env.NEXT_PUBLIC_WHATSAPP_CALLING_ENABLED === 'true';
}

/** v2.0-c: permission requests and outbound calls; needs the base calling switch too. */
export function callingOutboundEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return callingEnabled(env) && env.WHATSAPP_CALLING_OUTBOUND_ENABLED === 'true';
}

/** Browser mirror of callingOutboundEnabled. */
export function callingOutboundPublicEnabled(): boolean {
  return callingPublicEnabled() && process.env.NEXT_PUBLIC_WHATSAPP_CALLING_OUTBOUND_ENABLED === 'true';
}

/** left-a: calling hours, the missed-call message and the template call button; needs the base calling switch too. */
export function callHoursEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return callingEnabled(env) && env.WHATSAPP_CALL_HOURS_ENABLED === 'true';
}

/** Browser mirror of callHoursEnabled. */
export function callHoursPublicEnabled(): boolean {
  return callingPublicEnabled() && process.env.NEXT_PUBLIC_WHATSAPP_CALL_HOURS_ENABLED === 'true';
}
