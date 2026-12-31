/**
 * Embedded Signup (Meta Tech Provider flow): helpers shared by the browser
 * button and the server route. This file is client safe: no secrets, no
 * node-only imports. The server half lives in embedded-signup-connect.ts.
 *
 * Config (all three must be set, or the button hides and the route answers 503):
 *   NEXT_PUBLIC_META_APP_ID                  the Meta app the code is issued to
 *   NEXT_PUBLIC_META_EMBEDDED_SIGNUP_CONFIG_ID  the Facebook Login for Business configuration
 *   META_APP_SECRET_PRIMARY or META_APP_SECRET   server only; the code exchange uses
 *     META_APP_SECRET_PRIMARY when set, else the FIRST value of the
 *     comma-separated META_APP_SECRET (the webhook keeps accepting all of them).
 */

/** Origins Meta posts the WA_EMBEDDED_SIGNUP message from. */
export const EMBEDDED_SIGNUP_ORIGINS = ['https://www.facebook.com', 'https://web.facebook.com'] as const;

export function isEmbeddedSignupOrigin(origin: string): boolean {
  return (EMBEDDED_SIGNUP_ORIGINS as readonly string[]).includes(origin);
}

export interface EmbeddedSignupPublicConfig {
  appId: string;
  configId: string;
}

const META_ID = /^\d{1,32}$/;

/** Public config, or null when Embedded Signup is not configured. Reads NEXT_PUBLIC_ vars, so it is inlined into the client bundle. */
export function embeddedSignupPublicConfig(): EmbeddedSignupPublicConfig | null {
  const appId = process.env.NEXT_PUBLIC_META_APP_ID?.trim() ?? '';
  const configId = process.env.NEXT_PUBLIC_META_EMBEDDED_SIGNUP_CONFIG_ID?.trim() ?? '';
  if (!META_ID.test(appId) || !META_ID.test(configId)) return null;
  return { appId, configId };
}

export type EmbeddedSignupEvent =
  | { kind: 'finish'; wabaId: string; phoneNumberId: string }
  /** A WhatsApp Business app (coexistence) finish; v5 sends the number, older sessions only the WABA. */
  | { kind: 'bizApp'; wabaId: string | null; phoneNumberId: string | null }
  | { kind: 'cancel'; step: string | null }
  | { kind: 'error'; message: string | null; code?: number };

/**
 * Meta's codes for a number that cannot be connected as it is, to the text the admin gets (Settings.embeddedSignup.popup).
 * Source: Meta's page "Embedded Signup Flow Errors", read 1 January 2027.
 */
const POPUP_ERRORS = {
  2494064: 'registered', 3441070: 'inUse', 3441069: 'onWhatsApp', 3441093: 'disconnecting',
  3441067: 'otherPortfolio', 3441074: 'managed', 3441090: 'ownAccount', 3441091: 'billed',
  3441075: 'twoStepOn',
  3441045: 'notEligible', 3441077: 'notEligible',
} as const;
export type SignupPopupError = (typeof POPUP_ERRORS)[keyof typeof POPUP_ERRORS];

/** The text for a code the popup reported, or null for one we have no words for. */
export function signupPopupError(code: number | undefined): SignupPopupError | null {
  return code !== undefined && Object.hasOwn(POPUP_ERRORS, code) ? POPUP_ERRORS[code as keyof typeof POPUP_ERRORS] : null;
}

/**
 * The extras the button passes to FB.login. Embedded Signup v5 (v2 and v3 were
 * retired on 2026-10-15). WhatsApp Business app onboarding (coexistence) is on
 * by default in v5; it stays switched off unless coexistence is enabled
 * (coexistencePublicEnabled), because the ordinary connect registers the number
 * with a two-step PIN, which a number still in use on the WhatsApp Business app
 * must not get. sessionInfoVersion is not an input in v5.
 */
export const EMBEDDED_SIGNUP_EXTRAS = {
  version: 'v5',
  features: [{ name: 'whatsapp_business_app_onboarding', enabled: false }],
} as const;

/** v5 with WhatsApp Business app onboarding on (stated explicitly; it is v5's default): the coexistence path. */
export const EMBEDDED_SIGNUP_EXTRAS_WITH_BIZ_APP = {
  version: 'v5',
  features: [{ name: 'whatsapp_business_app_onboarding', enabled: true }],
} as const;

/**
 * WhatsApp Business app coexistence, browser side: NEXT_PUBLIC_WHATSAPP_COEXISTENCE_ENABLED
 * is 'true' exactly (a build variable, inlined by next build). The server also
 * needs WHATSAPP_COEXISTENCE_ENABLED=true (embedded-signup-connect.ts).
 */
export function coexistencePublicEnabled(): boolean {
  return process.env.NEXT_PUBLIC_WHATSAPP_COEXISTENCE_ENABLED === 'true';
}

/** The FB.login extras: the WhatsApp Business app path is offered only with coexistence on. */
export function embeddedSignupExtras(coexistence: boolean) {
  return coexistence ? EMBEDDED_SIGNUP_EXTRAS_WITH_BIZ_APP : EMBEDDED_SIGNUP_EXTRAS;
}

/** The shared WABA (v5: messaging_account_ids, older sessions: waba_id). */
function sharedWabaId(fields: Record<string, unknown>): unknown {
  const ids = fields.messaging_account_ids;
  if (Array.isArray(ids)) return ids.length === 1 ? ids[0] : null;
  return fields.waba_id;
}

/**
 * Parse a window message from the signup popup. Returns null for anything that
 * is not a WA_EMBEDDED_SIGNUP event from a Facebook origin. The caller must
 * pass the event origin; data may be a JSON string or an object. Accepts the v5
 * session info (messaging_account_ids, is_on_biz_app) and the older waba_id
 * shape. A WhatsApp Business app (coexistence) finish is reported as 'bizApp',
 * never as a number to register.
 */
export function parseEmbeddedSignupMessage(origin: string, data: unknown): EmbeddedSignupEvent | null {
  if (!isEmbeddedSignupOrigin(origin)) return null;
  let payload: unknown = data;
  if (typeof data === 'string') {
    try {
      payload = JSON.parse(data);
    } catch {
      return null;
    }
  }
  if (!payload || typeof payload !== 'object') return null;
  const { type, event, data: inner } = payload as { type?: unknown; event?: unknown; data?: unknown };
  if (type !== 'WA_EMBEDDED_SIGNUP') return null;
  const fields = (inner && typeof inner === 'object' ? inner : {}) as Record<string, unknown>;
  if (typeof event === 'string' && event.startsWith('FINISH')) {
    if (event === 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING' || fields.is_on_biz_app === true) {
      const waba = sharedWabaId(fields);
      const phone = fields.phone_number_id;
      return {
        kind: 'bizApp',
        wabaId: typeof waba === 'string' && META_ID.test(waba) ? waba : null,
        phoneNumberId: typeof phone === 'string' && META_ID.test(phone) ? phone : null,
      };
    }
    const wabaId = sharedWabaId(fields);
    const phoneNumberId = fields.phone_number_id;
    if (typeof wabaId !== 'string' || typeof phoneNumberId !== 'string') return null;
    if (!META_ID.test(wabaId) || !META_ID.test(phoneNumberId)) return null;
    return { kind: 'finish', wabaId, phoneNumberId };
  }
  if (event === 'CANCEL') {
    return { kind: 'cancel', step: typeof fields.current_step === 'string' ? fields.current_step : null };
  }
  if (event === 'ERROR') {
    const code = Number(fields.error_code);
    return { kind: 'error', message: typeof fields.error_message === 'string' ? fields.error_message : null, ...(Number.isInteger(code) && code > 0 ? { code } : {}) };
  }
  return null;
}

/** The POST body the button sends to /api/whatsapp/embedded-signup. */
export interface EmbeddedSignupRequest {
  code: string;
  waba_id: string;
  phone_number_id: string;
}

export function parseEmbeddedSignupRequest(body: unknown): EmbeddedSignupRequest | null {
  if (!body || typeof body !== 'object') return null;
  const { code, waba_id, phone_number_id } = body as Record<string, unknown>;
  if (typeof code !== 'string' || code.length < 1 || code.length > 2048 || /\s/.test(code)) return null;
  if (typeof waba_id !== 'string' || !META_ID.test(waba_id)) return null;
  if (typeof phone_number_id !== 'string' || !META_ID.test(phone_number_id)) return null;
  return { code, waba_id, phone_number_id };
}

/**
 * The POST body for a WhatsApp Business app (coexistence) finish:
 * { onboarding: 'biz_app', code, waba_id, phone_number_id? }. phone_number_id is
 * optional because only v5 sessions carry it; the server then picks the WABA's
 * one number that is on the WhatsApp Business app.
 */
export interface CoexistenceSignupRequest {
  code: string;
  waba_id: string;
  phone_number_id: string | null;
}

export function parseCoexistenceSignupRequest(body: unknown): CoexistenceSignupRequest | null {
  if (!body || typeof body !== 'object') return null;
  const { onboarding, code, waba_id, phone_number_id } = body as Record<string, unknown>;
  if (onboarding !== 'biz_app') return null;
  if (typeof code !== 'string' || code.length < 1 || code.length > 2048 || /\s/.test(code)) return null;
  if (typeof waba_id !== 'string' || !META_ID.test(waba_id)) return null;
  if (phone_number_id === undefined || phone_number_id === null || phone_number_id === '') return { code, waba_id, phone_number_id: null };
  if (typeof phone_number_id !== 'string' || !META_ID.test(phone_number_id)) return null;
  return { code, waba_id, phone_number_id };
}
