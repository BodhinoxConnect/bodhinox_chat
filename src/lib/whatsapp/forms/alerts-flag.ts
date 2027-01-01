/**
 * Backlog 186: alerts for form submissions and low ratings. On only when FORM_ALERTS_ENABLED is exactly "true", read at run time
 * on web and worker (both take in answers). Server only: the browser learns it from GET .../alerts and from low_review_alert_max in
 * the store settings. Off: as before, a web form always tells the owners and admins, and a WhatsApp form and a low rating nobody.
 */
export function formAlertsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.FORM_ALERTS_ENABLED === 'true';
}
