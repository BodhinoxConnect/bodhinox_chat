/**
 * S7a switch, web only, off by default (exactly `true`): opt in, opt out, block and unblock on POST /api/contacts/bulk.
 * Its own file so the phone app's settings (platform/mobile-config.ts) read it without loading the bulk actions.
 */
export function contactBulkConsentEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.CONTACT_BULK_CONSENT_ENABLED === 'true';
}
