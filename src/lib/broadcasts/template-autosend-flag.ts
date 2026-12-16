/**
 * Switch for the template approved alert and campaigns that send on approval (v1.3-b). Off unless exactly "true".
 *
 * TEMPLATE_APPROVAL_AUTOSEND_ENABLED (web and worker): the wizard's create call accepts a template still in review,
 * and an approval starts the campaigns waiting for it and alerts owners and admins.
 * NEXT_PUBLIC_TEMPLATE_APPROVAL_AUTOSEND_ENABLED (build): the wizard and Templates offer it.
 * With both unset campaigns need an approved template, as before. A campaign created while it was on stays paused
 * after it is turned off; a member can still resume it once the template is approved, or cancel it.
 */
export function templateApprovalAutosendEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.TEMPLATE_APPROVAL_AUTOSEND_ENABLED === 'true';
}

/** Browser mirror; Next inlines the literal process.env.NEXT_PUBLIC_ name at build. */
export function templateApprovalAutosendPublicEnabled(): boolean {
  return process.env.NEXT_PUBLIC_TEMPLATE_APPROVAL_AUTOSEND_ENABLED === 'true';
}
