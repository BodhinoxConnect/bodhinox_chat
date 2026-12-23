/**
 * v3.2-c: API key expiry, renewal and short-lived tokens. Exactly `'true'`, on web and worker, read at run time.
 * Off: keys are looked up exactly as before (a renewed key's previous secret and every `wacrm_tok_` token are refused),
 * the renew route and POST /api/v1/token answer 404, no reminder is scheduled and Settings shows nothing new.
 */
export function apiKeyExpiryEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.API_KEY_EXPIRY_ENABLED === 'true';
}
