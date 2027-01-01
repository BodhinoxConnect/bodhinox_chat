// v2.4-f web forms: the switches and limits (no node imports; the proxy and the browser read this too).
// While WEB_FORMS_ENABLED is anything but exactly 'true', every /api/web-forms and /api/public/forms route
// answers 404, /f/<key> is not found, flow links are sent unchanged and a queued reminder sends nothing.
// NEXT_PUBLIC_WEB_FORMS_ENABLED (a build variable) only shows the 'Web forms' button on the Forms page.

type Env = Record<string, string | undefined>;

/** Web forms are on only when WEB_FORMS_ENABLED is exactly 'true'. */
export function webFormsEnabled(env: Env = process.env): boolean {
  return env.WEB_FORMS_ENABLED === 'true';
}

/** The entry button: NEXT_PUBLIC_WEB_FORMS_ENABLED, inlined at build time. */
export function webFormsUiEnabled(): boolean {
  return process.env.NEXT_PUBLIC_WEB_FORMS_ENABLED === 'true';
}

export const MAX_FORMS_PER_WORKSPACE = 100;
/** An open draft is kept this long after its last save. */
export const DRAFT_TTL_MS = 7 * 24 * 3_600_000;
/** A personal link (signed ref) is valid this long. */
export const REF_TTL_S = 14 * 24 * 3600;
/** The download link a finished form gives works this long, so the thank-you screen can stay open for a day (backlog 189). */
export const FILE_LINK_TTL_S = 24 * 3600;
/** Public request bodies above this are refused unread. */
export const MAX_STEP_BODY_BYTES = 32_768;
/** Stored answers of one draft (the column's own CHECK is 65,536 bytes). */
export const MAX_ANSWERS_BYTES = 65_536;
/** New anonymous drafts one form may start per day (a signed personal link is not held by it). */
export const NEW_DRAFTS_PER_FORM_PER_DAY = 2000;
/** Days a finished answer with no contact is kept (accounts.web_form_answer_retention_days and its CHECK). */
export const ANSWER_RETENTION_DAYS = { default: 180, min: 30, max: 730 } as const;
/** The public form key: 12 lowercase letters or digits (the column's CHECK). */
export const PUBLIC_KEY = /^[a-z0-9]{12}$/;

/** Burst limits (database counted, src/lib/rate-limit.ts). */
export const WEB_FORM_LIMITS = {
  /** Per client IP: the form API, its saves, and renders of the page /f/<key> (`view`, only with RATE_LIMIT_REAL_IP_ENABLED). */
  page: { limit: 120, windowMs: 60_000 },
  step: { limit: 120, windowMs: 60_000 },
  view: { limit: 60, windowMs: 60_000 },
  /** Per form, all addresses together (limits.ts). Opening a form is two reads: the page, then the form API. */
  formRead: { limit: 1200, windowMs: 60_000 },
  formWrite: { limit: 1200, windowMs: 60_000 },
  /** Downloads of the file a form offers, counted apart, so they never hold visitors out of the form. */
  formFile: { limit: 600, windowMs: 60_000 },
} as const;
/** Durable per-IP limit on new anonymous drafts (hashed key in auth_rate_limits). */
export const WEB_FORM_DRAFT_OPEN_LIMIT = { action: 'webforms:draft:ip', maximum: 30, windowSeconds: 3600 } as const;

export const WEB_FORM_REMINDER_JOB = 'web_forms.reminder';
export const webFormReminderKey = (draftId: string) => `web_form_reminder:${draftId}`;
/** Writes a finished linked draft's save_to fields on the contact; queued with the finish (inbound lane). */
export const WEB_FORM_SAVE_TO_JOB = 'web_forms.save_to';
export const webFormSaveToKey = (draftId: string) => `web_form_save_to:${draftId}`;
