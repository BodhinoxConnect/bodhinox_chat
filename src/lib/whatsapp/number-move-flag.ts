/**
 * NUMBER_MOVE_GUIDE_ENABLED (web), off unless exactly "true": "My number is with another provider" in the Connect WhatsApp
 * dialog, a short guide before the ordinary Connect with Facebook (backlog 362). No server-only imports and no build
 * variable: the screen reads it from GET /api/whatsapp/numbers.
 */
export function numberMoveGuideEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.NUMBER_MOVE_GUIDE_ENABLED === 'true';
}
