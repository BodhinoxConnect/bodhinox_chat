/**
 * Switches for tidying templates and for one-tap login codes (v3.1-d). Both off unless exactly "true". No server-only
 * imports and no build variables: the screens ask GET /api/whatsapp/templates/features.
 *
 * TEMPLATE_ORGANISE_ENABLED (web and worker, worker first): bulk archive, bulk delete, limiting a template to teams, and
 * the library's Hindi wording. Off: archived, marked and limited templates are listed and sendable again as before, the
 * organise route answers 404, and a queued delete clears its mark without calling Meta.
 *
 * TEMPLATE_ONE_TAP_ENABLED (web and worker): authentication templates with Meta's one-tap autofill button. Off: a new or
 * edited one is refused; one made while it was on keeps its kind and keeps sending.
 */
type Env = Record<string, string | undefined>;

export function templateOrganiseEnabled(env: Env = process.env): boolean {
  return env.TEMPLATE_ORGANISE_ENABLED === 'true';
}

export function templateOneTapEnabled(env: Env = process.env): boolean {
  return env.TEMPLATE_ONE_TAP_ENABLED === 'true';
}
