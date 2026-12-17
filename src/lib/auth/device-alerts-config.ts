/**
 * v1.4-p: new-device sign-in alerts, "Approve new devices" and members' sessions for admins.
 * No server-only imports: the settings screen reads the build-time mirror.
 */
type Env = Record<string, string | undefined>;

/** Exactly `true`, on web and worker. Off: sign-in, sessions and cookies are as before v1.4-p. */
export function loginDeviceAlertsEnabled(env: Env = process.env): boolean {
  return env.LOGIN_DEVICE_ALERTS_ENABLED === 'true';
}
/** Build-time mirror for the browser; the routes still answer 404 unless the server switch is on. */
export function loginDeviceAlertsUiEnabled(): boolean {
  return process.env.NEXT_PUBLIC_LOGIN_DEVICE_ALERTS_ENABLED === 'true';
}

export const DEVICE_ALERT_JOB = 'auth.device_alert_email';
/** In seconds: the longest Chrome keeps a cookie (400 days). */
export const DEVICE_COOKIE_MAX_AGE = 400 * 24 * 60 * 60;
export const APPROVE_TTL_MS = 10 * 60 * 1000;
export const BLOCK_TTL_MS = 24 * 60 * 60 * 1000;
/** A device not used for this long is forgotten and counts as new again. */
export const KNOWN_DEVICE_RETENTION_DAYS = 180;
