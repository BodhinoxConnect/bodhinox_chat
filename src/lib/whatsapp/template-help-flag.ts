/**
 * Switches for help with templates Meta refused or paused (backlog 70 a). Both off unless exactly "true". No server-only
 * imports and no build variables: the screens ask GET /api/whatsapp/templates/features.
 *
 * TEMPLATE_HELP_ENABLED (web and worker, worker first): what each of Meta's reason codes means and what to change, Meta's own
 * recommendation, and a link to WhatsApp Manager. Off: the code alone is shown and Meta's recommendation is not stored.
 *
 * TEMPLATE_UNPAUSE_ENABLED (web): the "Unpause" button. Off: POST /api/whatsapp/templates/[id]/unpause answers 404.
 */
type Env = Record<string, string | undefined>;

export function templateHelpEnabled(env: Env = process.env): boolean {
  return env.TEMPLATE_HELP_ENABLED === 'true';
}

export function templateUnpauseEnabled(env: Env = process.env): boolean {
  return env.TEMPLATE_UNPAUSE_ENABLED === 'true';
}
