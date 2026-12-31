/**
 * v1.4-q: two-step login required for the team, and codes by email.
 * No server-only imports: the settings screen reads the build-time mirror.
 */
type Env = Record<string, string | undefined>;

/** Exactly `true`. Off: nobody is made to enrol and email codes cannot be chosen; a saved rule is ignored. */
export function mfaTeamEnforcementEnabled(env: Env = process.env): boolean {
  return env.MFA_TEAM_ENFORCEMENT_ENABLED === 'true';
}
/** Build-time mirror for the browser; the routes still answer 404 unless the server switch is on. */
export function mfaTeamEnforcementUiEnabled(): boolean {
  return process.env.NEXT_PUBLIC_MFA_TEAM_ENFORCEMENT_ENABLED === 'true';
}
/** Whether a code can be emailed at all: outgoing email and the key the codes are hashed with. */
export function emailCodesAvailable(env: Env = process.env): boolean {
  return !!env.SMTP_URL && !!env.AUTH_EMAIL_FROM && /^[a-f0-9]{64}$/i.test(env.AUTH_MFA_ENCRYPTION_KEY ?? '');
}

/** As long as a website session lives, so every one from before the rule ends inside the grace (phone app: saveMfaRule). */
export const MFA_GRACE_DAYS = 7;
export const EMAIL_CODE_TTL_MS = 10 * 60 * 1000;
/** Also the limit of the attempts check on auth_mfa_challenges. */
export const EMAIL_CODE_MAX_ATTEMPTS = 5;
export const EMAIL_CODE_RESEND_GAP_MS = 60 * 1000;
