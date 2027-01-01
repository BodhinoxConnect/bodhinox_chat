/**
 * v3.2-c: API key expiry, renewal and short-lived tokens. Exactly `'true'`, on web and worker, read at run time.
 * Off: keys are looked up exactly as before (a renewed key's previous secret and every `wacrm_tok_` token are refused),
 * the renew route and POST /api/v1/token answer 404, no reminder is scheduled and Settings shows nothing new.
 */
export function apiKeyExpiryEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.API_KEY_EXPIRY_ENABLED === 'true';
}

/**
 * Backlog 290: access levels for API keys and the two-step send. Exactly `'true'`, on web, read at run time.
 * Off: no key can be given a level, the prepare routes answer 404 to a key without one and Settings shows nothing new. A level a key
 * already has always counts: switching off must never let a key do more.
 */
export function apiKeyLevelsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.API_KEY_ACCESS_LEVELS_ENABLED === 'true';
}
