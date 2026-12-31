// A06 (107): a number's own WhatsApp username, behind WHATSAPP_USERNAME_ENABLED (web). The rules of a name, what the screen
// receives and the codes for Meta's answers; shared by the route and the dialog. The name lives at Meta only, nothing is stored.
// Docs, checked 27 December 2026: developers.facebook.com/documentation/business-messaging/whatsapp/business-scoped-user-ids
import type { MetaApiError } from './meta-api';

/** Server switch: WHATSAPP_USERNAME_ENABLED is exactly 'true' (web only). */
export function usernameEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.WHATSAPP_USERNAME_ENABLED === 'true';
}

export const USERNAME_MIN = 3;
export const USERNAME_MAX = 35;

export type UsernameProblem = 'length' | 'characters' | 'letter' | 'dots' | 'www' | 'domain';

/** As Meta compares names: without the @ people type in front, and in small letters. */
export const normalizeUsername = (raw: string): string => raw.trim().replace(/^@/, '').toLowerCase();

/** Which of Meta's rules a normalized name breaks. Meta calls its list of web endings examples, so it may refuse more. */
export function usernameProblem(name: string): UsernameProblem | null {
  if (/[^a-z0-9._]/.test(name)) return 'characters';
  if (name.length < USERNAME_MIN || name.length > USERNAME_MAX) return 'length';
  if (!/[a-z]/.test(name)) return 'letter';
  if (name.startsWith('www.')) return 'www';
  if (/^\.|\.$|\.\./.test(name)) return 'dots';
  if (/\.(com|org|net|int|edu|gov|mil|arpa|html|htm|txt|xml)$/.test(name)) return 'domain';
  return null;
}

/** 'active': Meta's "approved", which customers see where WhatsApp has usernames. null: a state Meta's page does not list. */
export type UsernameState = 'none' | 'reserved' | 'active' | null;

export interface UsernameNow {
  username: string | null;
  state: UsernameState;
}

export interface UsernameView extends UsernameNow {
  /** Also used in the WhatsApp Business app: Meta lets only the app change the name. */
  managed_in_app: boolean;
  /** Names Meta keeps for this business; only for admins. */
  suggestions: string[];
}

/** Every refusal the screen has its own text for (whatsappNumbers.username.errors). */
export const USERNAME_ERRORS = [
  'invalid_username', 'taken', 'limit_too_low', 'linked_page', 'linked_instagram', 'other_number', 'phone_app', 'other_reserved',
  'too_many_changes', 'not_registered', 'no_permission', 'number_unknown', 'reconnect', 'busy', 'refused', 'unclear', 'read_failed',
  'disconnected', 'not_found', 'signed_out', 'plan', 'failed',
] as const;
export type UsernameError = (typeof USERNAME_ERRORS)[number];

const META_CODES: Record<number, UsernameError> = {
  10: 'no_permission',
  33: 'number_unknown',
  100: 'invalid_username',
  133010: 'not_registered',
  147001: 'taken',
  147002: 'limit_too_low',
  147003: 'linked_page',
  147004: 'linked_instagram',
  147005: 'other_number',
  147006: 'phone_app',
  147007: 'other_reserved',
};

/**
 * What Meta's refusal means, or null when the answer does not say that nothing was changed (no answer, a 5xx, a
 * temporary fault): then the name is read again and never sent a second time.
 */
export function usernameRefusal(error: unknown): UsernameError | null {
  const { code, subcode, httpStatus } = (error ?? {}) as Partial<Pick<MetaApiError, 'code' | 'subcode' | 'httpStatus'>>;
  if (typeof httpStatus !== 'number') return null;
  if (code === 190 || httpStatus === 401) return 'reconnect';
  if (code === 100 && subcode === 33) return 'number_unknown';
  if (typeof code === 'number' && Object.hasOwn(META_CODES, code)) return META_CODES[code];
  if (code === 130429 && subcode === 2655131) return 'too_many_changes';
  if (code === 4 || code === 17 || code === 80007 || code === 130429 || httpStatus === 429) return 'busy';
  if (typeof code === 'number' && code >= 200 && code <= 299) return 'no_permission';
  // 1 and 2 are Meta's "unknown" and "temporary" faults.
  return httpStatus >= 400 && httpStatus < 500 && httpStatus !== 408 && code !== 1 && code !== 2 ? 'refused' : null;
}
