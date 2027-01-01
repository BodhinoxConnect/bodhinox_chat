/**
 * Backlog 180: form completion reports. On only when FORM_REPORTS_ENABLED is exactly "true", read at run time on web and worker
 * (both send forms, and the worker compiles segments). Server only: the browser learns it from `reports: true` in
 * GET /api/whatsapp/forms/[id]. Off: no send is linked to its message, the report answers 404, and the segment condition
 * "WhatsApp form" is refused and matches nobody.
 */
export function formReportsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.FORM_REPORTS_ENABLED === 'true';
}
