/** ie-a: quiet hours and the weekly limit for automated marketing. Off unless exactly `true` (web and worker). */
export function sendGuardEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.SEND_GUARD_ENABLED === 'true';
}
