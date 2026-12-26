/**
 * S7a switch, web only, off by default (exactly `true`): opt in, opt out, block and unblock on POST /api/contacts/bulk.
 * Set it only once web AND worker run this release: from then on a member's opt-out is marked (contacts.opt_out_by_member_at)
 * as one an opt-in for many may clear, because every worker writes a later STOP as the customer's own.
 * Its own file so the phone app's settings (platform/mobile-config.ts) read it without loading the bulk actions.
 */
export function contactBulkConsentEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.CONTACT_BULK_CONSENT_ENABLED === 'true';
}
