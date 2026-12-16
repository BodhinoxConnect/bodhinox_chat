/**
 * v1.3-h tasks on leads: /tasks, /api/tasks, task reminders and their notification setting. On only when
 * TASKS_ON_LEADS_ENABLED is exactly "true" (web and worker, read at run time). Server only: the navigation
 * learns it from the workspace channels state.
 */
export function tasksOnLeadsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.TASKS_ON_LEADS_ENABLED === 'true';
}
