export class AuthError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string = 'auth_error'
  ) {
    super(message);
    this.name = 'AuthError';
  }
}
/** A campaign route was asked to use a WhatsApp number outside the member's channel access (broadcasts/number-access). */
export const NUMBER_NOT_ALLOWED = 'number_not_allowed';
/** A member's own AI limit is reached (AiMemberLimitError); the message is already in the member's language. */
export const MEMBER_LIMIT = 'member_limit';
/** The same for an Instagram account. */
export const INSTAGRAM_NOT_ALLOWED = 'instagram_not_allowed';
/** Refusals whose code reaches the page, which has their text in the member's language (Campaigns.actions.errors). */
export const ACCESS_REFUSALS: readonly unknown[] = [NUMBER_NOT_ALLOWED, INSTAGRAM_NOT_ALLOWED];
export class UnauthorizedError extends AuthError {
  constructor(message = 'Authentication required') {
    super(message, 401, 'unauthorized');
  }
}
export class ForbiddenError extends AuthError {
  constructor(message = 'Access denied') {
    super(message, 403, 'forbidden');
  }
}
