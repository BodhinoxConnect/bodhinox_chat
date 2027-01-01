/**
 * Backlog 280: the read-only account reports of the public API (number health, WhatsApp charges, plan and AI credit use, pipeline
 * numbers). Exactly `'true'`, on web, read at run time. Off: the routes answer 404 and a new key cannot get their scopes.
 */
export function apiV1ReportsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.API_V1_REPORTS_ENABLED === 'true';
}
