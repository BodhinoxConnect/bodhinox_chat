/**
 * v1.5-k automation health: /automation/health, /api/automations/health, "Why is this failing?" and the daily check. On
 * only when AI_AUTOMATION_DOCTOR_ENABLED is exactly "true" (web and worker, read at run time). Server only: the browser
 * learns it from the workspace channels state. Off: nothing is read, queued or stored; stored rows stay and still age out.
 */
export function automationDoctorEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.AI_AUTOMATION_DOCTOR_ENABLED === 'true';
}
