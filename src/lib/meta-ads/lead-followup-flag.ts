/**
 * AD_LEAD_FOLLOWUP_ENABLED (exactly "true", web and worker; default off). Off: no lead gets an automatic template, no
 * follow-up row or job is written, a job already queued settles 'disabled', the follow-up and per-ad routes answer 404, the
 * inbox "From ads" view is empty and not offered, and no response carries a new key.
 */
export function adLeadFollowupEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.AD_LEAD_FOLLOWUP_ENABLED === 'true';
}
