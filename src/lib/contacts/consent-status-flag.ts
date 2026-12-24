/**
 * v1.1-i switch, on web and worker, off by default (exactly `true`). Its own file so the flow templates and other
 * light modules can read it without loading the database client. Consent history is written whatever it says.
 */
export function consentStatusV2Enabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.CONSENT_STATUS_V2_ENABLED === 'true';
}
