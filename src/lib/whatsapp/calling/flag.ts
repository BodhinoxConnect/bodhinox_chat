/**
 * WhatsApp calling switch (v2.0-a). Off unless exactly "true".
 *
 * WHATSAPP_CALLING_ENABLED (web and worker): stores `calls` webhooks, runs the ringing sweep and serves
 * the per-number calling route. NEXT_PUBLIC_WHATSAPP_CALLING_ENABLED (build): shows the settings row.
 * With both unset every existing path behaves exactly as before.
 */
export const CALLS_WEBHOOK_FIELD = 'calls';

export function callingEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.WHATSAPP_CALLING_ENABLED === 'true';
}

/** Browser mirror; Next inlines the literal process.env.NEXT_PUBLIC_ name at build. */
export function callingPublicEnabled(): boolean {
  return process.env.NEXT_PUBLIC_WHATSAPP_CALLING_ENABLED === 'true';
}
