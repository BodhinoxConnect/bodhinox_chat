// A06 (112): invites to be co-author of another account's Instagram post, behind INSTAGRAM_COLLAB_INVITES_ENABLED (web).
// What the card receives and the codes for Meta's answers; shared by the route and the card. The invites live at Meta only,
// nothing is stored. Only accounts connected with Unified Login: Meta has no invites for Instagram Login.
// Docs, checked 27 December 2026 (they list no error codes for invites, so these are the general Graph API ones):
// developers.facebook.com/documentation/instagram-platform/instagram-graph-api/reference/ig-user/collaboration
import type { MetaApiError } from '@/lib/whatsapp/meta-api';

export interface CollabInvite {
  media_id: string;
  owner: string | null;
  caption: string | null;
  /** An https link on Instagram's own servers that expires. Null for a video or when Meta sends none. */
  picture_url: string | null;
}

export interface CollabInvitePage {
  invites: CollabInvite[];
  /** Meta has more than these. */
  more: boolean;
}

/** 'gone': no clear answer, and the invite is no longer in Meta's list. */
export type CollabResult = 'accepted' | 'declined' | 'gone';

/** Every refusal the card has its own text for (Instagram.collabInvites.errors). */
export const COLLAB_ERRORS = [
  'other_login', 'reconnect', 'no_permission', 'disconnected', 'busy', 'refused', 'unclear', 'read_failed', 'not_found', 'forbidden',
  'signed_out', 'plan', 'failed',
] as const;
export type CollabError = (typeof COLLAB_ERRORS)[number];

/** The refusals that connecting the account again can solve. */
export const COLLAB_RECONNECT: readonly CollabError[] = ['other_login', 'reconnect', 'no_permission', 'disconnected'];

/** An invite that is missing from a whole list was answered (or taken back). A cut-off list proves nothing. */
export const inviteGone = (page: CollabInvitePage, mediaId: string): boolean =>
  !page.more && !page.invites.some((invite) => invite.media_id === mediaId);

/**
 * What Meta's refusal means, or null when the answer does not say that nothing was changed (no answer, a 5xx, a
 * temporary fault): then the list is read again and the answer is never sent a second time.
 */
export function collabRefusal(error: unknown): CollabError | null {
  const { code, httpStatus } = (error ?? {}) as Partial<Pick<MetaApiError, 'code' | 'httpStatus'>>;
  if (typeof httpStatus !== 'number') return null;
  if (code === 190 || httpStatus === 401) return 'reconnect';
  if (httpStatus === 429 || [4, 17, 32, 613, 80002, 80004].includes(code ?? -1)) return 'busy';
  if (code === 3 || code === 10 || (typeof code === 'number' && code >= 200 && code <= 299)) return 'no_permission';
  // 1 and 2 are Meta's "unknown" and "temporary" faults.
  return httpStatus >= 400 && httpStatus < 500 && httpStatus !== 408 && code !== 1 && code !== 2 ? 'refused' : null;
}
