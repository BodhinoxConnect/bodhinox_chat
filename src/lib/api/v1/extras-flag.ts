/**
 * v3.2-e: the public API additions (bulk contact update, lists and segments, media). Exactly `'true'`, on the worker first,
 * then the web, read at run time. Off: the new routes answer 404 and a new key cannot get the new scopes; a bulk update
 * already accepted still finishes.
 */
export function apiV1ExtrasEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.API_V1_EXTRAS_ENABLED === 'true';
}
