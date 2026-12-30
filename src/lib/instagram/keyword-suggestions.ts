// v3.3-a: "Suggest keywords" of a comment trigger (IG_COMMENT_MATCH_V2_ENABLED): the words several people used in the
// newest comments of one post. Counting only, no AI. The comments are read from Instagram for this one answer: their
// text stays in memory and is never stored, logged or returned; a word is returned only when at least 3 different
// people wrote it, so one person's own words never are.
import { hasMinRole } from '@/lib/auth/roles';
import { requireFeature } from '@/lib/billing/entitlements';
import { withTenant } from '@/lib/db/tenant';
import { hasLink, normalizeMatchText } from '@/lib/moderation/text-match';
import { graphErrorCode, isAccountPost, loadToken } from './comment-catchup';
import { igCommentMatchV2Enabled, instagramConfig } from './config';
import type { InstagramActor } from './connection';
import { InstagramError } from './errors';
import { InstagramGraphInputError, listMediaComments, onConnection, type ModerationComment } from './graph';
import { isOwnComment } from './own-comment';

export const SUGGESTION_PAGES = 8;
export const SUGGESTION_WORDS = 10;
/** Fewer people than this and a word is not returned. */
export const SUGGESTION_MIN_PEOPLE = 3;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MEDIA_ID = /^\d{1,32}$/;
const WORDS = /[\p{L}\p{N}\p{M}_]+/gu;

/** Words that say nothing about what the person wants: English, Hindi, and Hindi in Latin letters. */
const COMMON = new Set(normalizeMatchText(`
  a about all also am an and any are as at be been but by can cant could did didnt do does doesnt dont for from get got had has have he her here hers hey hi
  hello him his how i if im in is isnt it its ive just let like love me mine more most much my need nice no not now of off ok okay on one only or
  other our out over pl please pls plz she so some such than thank thanks thankyou that the their them then there these they this those to
  too us very want was we well were what whats when where which who why will with would wow yes yeah you your yours
  aap apka apke apki aur bhai bhi chahiye didi hai hain haan hain hi ho hoga hum is iska iske iski ja jo ka kar karo ke ki ko koi kya kyu
  liye main maam madam me mein mera mere meri mujhe na nahi nahin nhi par pe sab se sir tha thi to tum ye yeh wo woh
  और आप आपका आपकी आपके इस इसका इसकी एक का की के को कोई क्या जी तो था थी थे न नहीं ने पर बहुत भी मुझे मेरा मेरी मेरे में मैं यह ये वह वो से है हैं हो हम
`).split(' '));

/** The person's words: links, @names and email addresses are dropped whole, then numbers and common words. */
function wordsOf(text: string): Set<string> {
  const plain = normalizeMatchText(text).split(' ').filter((part) => !part.includes('@') && !hasLink(part)).join(' ').replace(/['’]/g, '');
  return new Set((plain.match(WORDS) ?? []).filter((word) => [...word].length >= 2 && /\p{L}/u.test(word) && !COMMON.has(word)));
}

/** Pure: the words most people used, most first. Hidden comments (often spam) and those by the account itself or by nobody known do not count. */
export function suggestKeywords(comments: readonly Pick<ModerationComment, 'text' | 'fromId' | 'username' | 'hidden'>[], accountIgId: string,
  accountUsername: string | null): string[] {
  const people = new Map<string, Set<string>>();
  for (const comment of comments) {
    const person = comment.fromId ?? comment.username?.toLowerCase();
    if (!person || !comment.text || comment.hidden
      || isOwnComment({ fromIgsid: comment.fromId, fromUsername: comment.username ?? undefined }, accountIgId, accountUsername, true)) continue;
    for (const word of wordsOf(comment.text)) people.set(word, (people.get(word) ?? new Set()).add(person));
  }
  return [...people].filter(([, who]) => who.size >= SUGGESTION_MIN_PEOPLE)
    .sort(([a, one], [b, two]) => two.size - one.size || (a < b ? -1 : 1))
    .slice(0, SUGGESTION_WORDS).map(([word]) => word);
}

/** Admin: up to 10 words for a post of this account. `comments`: how many comments were read (at most 200). */
export async function keywordSuggestions(actor: InstagramActor, instagramAccountId: string, mediaId: string): Promise<{ words: string[]; comments: number }> {
  if (!instagramConfig() || !igCommentMatchV2Enabled()) throw new InstagramError('instagram_not_enabled');
  if (!hasMinRole(actor.role, 'admin')) throw new InstagramError('forbidden');
  if (!UUID.test(instagramAccountId)) throw new InstagramError('not_found');
  if (!MEDIA_ID.test(mediaId)) throw new InstagramError('invalid_request');
  // Read as the member first, so another workspace's id is a 404 before a token is loaded.
  await withTenant(actor, async (tx) => {
    await requireFeature(tx, actor.accountId, 'instagram');
    const rows = await tx.$queryRaw<unknown[]>`
      SELECT 1 AS found FROM instagram_accounts WHERE account_id=${actor.accountId}::uuid AND id=${instagramAccountId}::uuid`;
    if (!rows.length) throw new InstagramError('not_found');
  });
  const loaded = await loadToken(actor.accountId, instagramAccountId);
  if (typeof loaded === 'string') throw new InstagramError(loaded);
  const { secret, token } = loaded;
  const comments: ModerationComment[] = [];
  try {
    // A token may read other connected accounts' posts, so the post must be this account's own.
    if (!(await isAccountPost(secret, token, mediaId))) throw new InstagramGraphInputError('Post of another account');
    let after: string | undefined;
    for (let page = 0; page < SUGGESTION_PAGES; page++) {
      const result = await onConnection(secret.connection_kind, () => listMediaComments(mediaId, token, after));
      comments.push(...result.comments);
      if (!result.next) break;
      after = result.next;
    }
  } catch (error) {
    throw new InstagramError(graphErrorCode(error));
  }
  return { words: suggestKeywords(comments, secret.ig_user_id, secret.username), comments: comments.length };
}
