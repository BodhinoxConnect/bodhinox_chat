// Backlog 262: the one place that decides whether Meta's answer means "this Instagram account is limited now". Pure.
import { MetaApiError } from '@/lib/whatsapp/meta-api';

/** 'rate': too many calls, wait a little. 'blocked': temporarily blocked for a policy, wait longer. */
export type InstagramLimitKind = 'rate' | 'blocked';

/**
 * Meta's rate limit codes (developers.facebook.com/docs/graph-api/overview/rate-limiting): app 4, user 17, Page 32, custom 613,
 * Page with a system user token 80001, Instagram 80002, Messenger 80006. 341 "application limit reached" is in
 * developers.facebook.com/docs/graph-api/guides/error-handling.
 */
const RATE_CODES = new Set([4, 17, 32, 341, 613, 80001, 80002, 80006]);
/**
 * The same codes about one person or one notification (developers.facebook.com/docs/messenger-platform/error-codes): opt-in requests to
 * one user, tagged messages to one person, the minimum delay of a marketing message.
 */
const ONE_PERSON = new Set(['613:1893016', '613:2018338', '4:2018354']);

/** A dead token, a missing permission and a refusal because of one person are never a limit of the account. */
export function instagramAccountLimit(error: unknown): InstagramLimitKind | null {
  if (!(error instanceof MetaApiError)) return null;
  const { code, subcode } = error;
  // 368 "temporarily blocked for policies violations" (error-handling guide); 10/1893063 "temporarily restricted from sending
  // messages" and 100/2534029 "blocked from sending messages via the IG Messaging API" (Messenger error codes).
  if (code === 368 || (code === 10 && subcode === 1893063) || (code === 100 && subcode === 2534029)) return 'blocked';
  if (code !== null && ONE_PERSON.has(`${code}:${subcode}`)) return null;
  return error.httpStatus === 429 || RATE_CODES.has(code ?? -1) ? 'rate' : null;
}
