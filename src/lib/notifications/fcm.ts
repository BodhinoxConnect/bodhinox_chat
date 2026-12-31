/**
 * Firebase Cloud Messaging (HTTP v1): alerts for the phone app, behind PHONE_PUSH_SEND_ENABLED (worker only).
 *
 * The key of the Firebase service account comes from the environment only: FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL
 * and FIREBASE_PRIVATE_KEY (PEM; "\n" may stand for a line break). Without all three nothing is sent.
 *
 * A message carries data only, no notification: the app shows it in the member's language (lib/push.dart). Unlike a
 * browser push it is not encrypted to the phone: Google can read the data. Tokens, data, keys and Firebase's own error
 * texts are never logged or thrown.
 */
import { importPKCS8, SignJWT } from 'jose';
import { PUSH_TTL_SECONDS } from './web-push';

export interface FcmConfig { projectId: string; clientEmail: string; privateKey: string }
export type FcmFetch = (url: string, init: RequestInit) => Promise<Response>;

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const TIMEOUT_MS = 5_000;
/** The longest wait Firebase may ask for before the one retry. */
const MAX_RETRY_WAIT_S = 3;

/** Null while the switch is not exactly 'true', or a key is missing or not of the right form: nothing is queued or sent. */
export function phonePushConfig(env: Record<string, string | undefined> = process.env): FcmConfig | null {
  if (env.PHONE_PUSH_SEND_ENABLED !== 'true') return null;
  const projectId = env.FIREBASE_PROJECT_ID?.trim() ?? '';
  const clientEmail = env.FIREBASE_CLIENT_EMAIL?.trim() ?? '';
  const privateKey = env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, '\n').trim() ?? '';
  // The project id goes into the address that is called.
  if (!/^[a-z0-9-]{4,63}$/.test(projectId) || !/^[^\s@]+@[^\s@]+$/.test(clientEmail) || !/^-----BEGIN PRIVATE KEY-----\n/.test(privateKey)) return null;
  return { projectId, clientEmail, privateKey };
}

/** At worker start: says once, without any value, that the switch is on and nothing can be sent. Never throws. */
export async function reportUnusablePhonePush(env: Record<string, string | undefined> = process.env): Promise<void> {
  if (env.PHONE_PUSH_SEND_ENABLED !== 'true') return;
  const config = phonePushConfig(env);
  if (!config || !await importPKCS8(config.privateKey, 'RS256').catch(() => null))
    console.error('[notifications] PHONE_PUSH_SEND_ENABLED is on, but the FIREBASE_ variables are missing or unusable: no phone alert is sent');
}

const post = (send: FcmFetch | undefined, url: string, init: RequestInit) => (send ?? fetch)(url,
  { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS), ...init });

let cached: { clientEmail: string; accessToken: string; until: number } | null = null;
let signingIn: Promise<string> | null = null;

/** Google's access token for the service account, kept until shortly before it ends or Firebase refuses it. Throws when Google gives none. */
export async function fcmAccessToken(config: FcmConfig, send?: FcmFetch): Promise<string> {
  if (cached?.clientEmail === config.clientEmail && Date.now() < cached.until) return cached.accessToken;
  // Several phones may ask at once: one sign-in serves them all.
  signingIn ??= signIn(config, send).finally(() => { signingIn = null; });
  return signingIn;
}

async function signIn(config: FcmConfig, send?: FcmFetch): Promise<string> {
  const issuedAt = Math.floor(Date.now() / 1000);
  const assertion = await new SignJWT({ scope: 'https://www.googleapis.com/auth/firebase.messaging' })
    .setProtectedHeader({ alg: 'RS256', typ: 'JWT' }).setIssuer(config.clientEmail).setAudience(TOKEN_URL)
    .setIssuedAt(issuedAt).setExpirationTime(issuedAt + 3600).sign(await importPKCS8(config.privateKey, 'RS256'));
  const response = await post(send, TOKEN_URL, {
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
  });
  const answer = response.ok ? await response.json() as { access_token?: unknown; expires_in?: unknown } : {};
  if (typeof answer.access_token !== 'string' || !answer.access_token) throw new Error(`Google sign-in for Firebase refused (${response.status})`);
  cached = { clientEmail: config.clientEmail, accessToken: answer.access_token, until: Date.now() + (Number(answer.expires_in) || 0) * 1000 - 5 * 60_000 };
  return cached.accessToken;
}

/** Firebase's code word for a refusal, or HTTP_<status>. */
async function errorCode(response: Response): Promise<string> {
  const body = await response.json().catch(() => null) as { error?: { status?: unknown; details?: { errorCode?: unknown }[] } } | null;
  const details = Array.isArray(body?.error?.details) ? body.error.details : [];
  const code = details.find((detail) => detail?.errorCode)?.errorCode ?? body?.error?.status;
  return typeof code === 'string' && /^[A-Z0-9_]{1,60}$/.test(code) ? code : `HTTP_${response.status}`;
}

/** Codes that say nothing about the phone or the message: Firebase is down, or does not accept our sign-in. */
export const FCM_NO_ANSWER = /^(NO_ANSWER|UNAVAILABLE|INTERNAL|UNAUTHENTICATED|HTTP_(401|5\d\d))$/;

/**
 * Sends one message to one phone. Never throws. 'SENT'; 'UNREGISTERED' when the token is dead (only on Firebase's own
 * word for it: a wrong project also answers 404); 'NO_ANSWER' when it is not known whether Firebase took it, which is
 * never tried again; else a code word. Only "busy" (429, 503) is tried a second time, once.
 * A refused access token is dropped, so the next send signs in again.
 */
export async function sendToPhone(config: FcmConfig, token: string, data: Record<string, string>, send?: FcmFetch): Promise<string> {
  const body = JSON.stringify({ message: {
    token, data,
    android: { priority: 'HIGH', ttl: `${PUSH_TTL_SECONDS}s` },
    // Apple takes a message without a text of its own only as a background one, at low priority.
    apns: {
      headers: { 'apns-push-type': 'background', 'apns-priority': '5', 'apns-expiration': String(Math.floor(Date.now() / 1000) + PUSH_TTL_SECONDS) },
      payload: { aps: { 'content-available': 1 } },
    },
  } });
  for (let first = true; ; first = false) {
    try {
      const accessToken = await fcmAccessToken(config, send);
      const response = await post(send, `https://fcm.googleapis.com/v1/projects/${config.projectId}/messages:send`, {
        headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' }, body,
      });
      if (response.ok) return 'SENT';
      const wait = Number(response.headers.get('retry-after') ?? 1);
      if (!first || ![429, 503].includes(response.status) || !(wait >= 0 && wait <= MAX_RETRY_WAIT_S)) {
        const code = await errorCode(response);
        // Not for THIRD_PARTY_AUTH_ERROR, a 401 too: that is Apple's key in the Firebase project.
        if (['UNAUTHENTICATED', 'HTTP_401'].includes(code) && cached?.accessToken === accessToken) cached = null;
        return code;
      }
      await new Promise((resolve) => setTimeout(resolve, wait * 1000));
    } catch {
      return 'NO_ANSWER';
    }
  }
}
