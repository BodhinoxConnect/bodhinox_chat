// A06 (112) invites to be co-author of another account's post. 404 not_available on both methods while
// INSTAGRAM_COLLAB_INVITES_ENABLED (or Instagram) is off. Admins of the workspace the account belongs to.
// GET: 200 { invites: [{ media_id, owner, caption, picture_url }], more }, at most two pages of Meta's list. 20 an hour per account.
// POST { media_id, accept }: asks Meta once, 200 { result: 'accepted'|'declined' }; 200 { result: 'gone' } after no clear answer
//     when the invite left the list; 502 unclear { invites?, more? }: the list was read again and still has it (or could not be
//     read); the answer is never sent a second time. 400 invalid_request. 25 an hour per account.
// Both: 403 forbidden, 404 not_found (also another workspace's account), 409 disconnected | other_login (not connected with Unified
//     Login) | reconnect, 422 with one code for each refusal of Meta (src/lib/instagram/collab-invites.ts), 429; GET 502 read_failed.
// Nothing is stored. The audit entry is written before Meta is asked and names the account, not the post.
// The token and Meta's own words never leave the server.
import { NextResponse } from 'next/server';
import { z } from 'zod';

import { hasMinRole } from '@/lib/auth/roles';
import { assertMutation, requireSession, type AuthContext } from '@/lib/auth/session';
import { requireFeature } from '@/lib/billing/entitlements';
import { withTenant } from '@/lib/db/tenant';
import { collabRefusal, inviteGone, type CollabError, type CollabInvitePage, type CollabResult } from '@/lib/instagram/collab-invites';
import { instagramCollabInvitesEnabled, instagramConfig } from '@/lib/instagram/config';
import { asWorker, loadAccountSecretTx, readToken } from '@/lib/instagram/connection';
import { answerCollabInvite, listCollabInvites, onConnection } from '@/lib/instagram/graph';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';
import { actorOf, isUuid, NO_STORE, readJson, routeError } from '../../../_lib/route';

export const runtime = 'nodejs';

type Params = { params: Promise<{ id: string }> };

const HOUR = 60 * 60_000;
const READS = { limit: 20, windowMs: HOUR };
const ANSWERS = { limit: 25, windowMs: HOUR };
const Answer = z.object({ media_id: z.string().regex(/^\d{1,32}$/), accept: z.boolean() }).strict();

const STATUS: Partial<Record<CollabError | 'not_available' | 'invalid_request', number>> = {
  not_available: 404, invalid_request: 400, not_found: 404, forbidden: 403, disconnected: 409, other_login: 409, reconnect: 409,
  read_failed: 502, unclear: 502,
};
const refuse = (code: CollabError | 'not_available' | 'invalid_request', status = STATUS[code] ?? 422, detail: object = {}) =>
  NextResponse.json({ ...detail, error: code, code }, { status, headers: NO_STORE });

const available = () => instagramCollabInvitesEnabled() && instagramConfig() !== null;

function logMeta(action: 'read' | 'answer', error: unknown) {
  const code = error && typeof error === 'object' && 'code' in error ? (error as { code: unknown }).code : null;
  console.error(`[instagram-collab-invites] ${action} failed`, { code });
}

interface Account { kind: string | null; igUserId: string; token: string }

/** The account with its token, or why it has no invites. `accept` records the answer that follows. */
async function loadAccount(session: AuthContext, id: string, accept?: boolean): Promise<Account | CollabError> {
  const { accountId } = session;
  // As the member first (RLS), so another workspace's account is not found before a token is read.
  const refusal = await withTenant(actorOf(session), async (tx): Promise<CollabError | null> => {
    await requireFeature(tx, accountId, 'instagram');
    const [row] = await tx.$queryRaw<{ status: string; connection_kind: string | null }[]>`
      SELECT status, connection_kind FROM instagram_accounts WHERE account_id=${accountId}::uuid AND id=${id}::uuid`;
    if (!row) return 'not_found';
    if (row.status === 'disconnected') return 'disconnected';
    if (row.connection_kind !== 'unified') return 'other_login';
    return row.status === 'token_invalid' ? 'reconnect' : null;
  });
  if (refusal) return refusal;
  const secret = await asWorker(accountId, (tx) => loadAccountSecretTx(tx, accountId, id));
  const token = secret && readToken(secret);
  if (!token) return 'reconnect';
  if (accept !== undefined) {
    await withTenant(actorOf(session), (tx) => tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id)
      VALUES(${accountId}::uuid,${session.userId}::uuid,${accept ? 'instagram.collab_invite.accept' : 'instagram.collab_invite.decline'},${id})`);
  }
  return { kind: secret.connection_kind, igUserId: secret.ig_user_id, token };
}

const readInvites = (account: Account): Promise<CollabInvitePage> =>
  onConnection(account.kind, () => listCollabInvites(account.igUserId, account.token));

export async function GET(request: Request, { params }: Params) {
  if (!available()) return refuse('not_available');
  try {
    const session = await requireSession(request);
    if (!hasMinRole(session.role, 'admin')) return refuse('forbidden');
    const { id } = await params;
    if (!isUuid(id)) return refuse('not_found');
    const limit = await checkRateLimit(`instagramCollabRead:${session.accountId}:${id.toLowerCase()}`, READS);
    if (!limit.success) return rateLimitResponse(limit);
    const account = await loadAccount(session, id);
    if (typeof account === 'string') return refuse(account);
    try {
      return NextResponse.json(await readInvites(account), { headers: NO_STORE });
    } catch (error) {
      logMeta('read', error);
      const code = collabRefusal(error);
      return code && code !== 'refused' ? refuse(code, 422) : refuse('read_failed');
    }
  } catch (error) {
    return routeError(error);
  }
}

export async function POST(request: Request, { params }: Params) {
  if (!available()) return refuse('not_available');
  try {
    const session = await requireSession(request);
    await assertMutation(request, session);
    if (!hasMinRole(session.role, 'admin')) return refuse('forbidden');
    const { id } = await params;
    if (!isUuid(id)) return refuse('not_found');
    const parsed = Answer.safeParse(await readJson(request));
    if (!parsed.success) return refuse('invalid_request');
    const { media_id: mediaId, accept } = parsed.data;
    const limit = await checkRateLimit(`instagramCollabAnswer:${session.accountId}:${id.toLowerCase()}`, ANSWERS);
    if (!limit.success) return rateLimitResponse(limit);
    const account = await loadAccount(session, id, accept);
    if (typeof account === 'string') return refuse(account);
    const done = (result: CollabResult) => NextResponse.json({ result }, { headers: NO_STORE });
    try {
      if (await onConnection(account.kind, () => answerCollabInvite(account.igUserId, account.token, mediaId, accept)))
        return done(accept ? 'accepted' : 'declined');
    } catch (error) {
      logMeta('answer', error);
      const code = collabRefusal(error);
      if (code) return refuse(code, 422);
    }
    // No clear answer: read the list again, never answer again.
    const now = await readInvites(account).catch((error) => { logMeta('read', error); return null; });
    return now && inviteGone(now, mediaId) ? done('gone') : refuse('unclear', 502, now ?? {});
  } catch (error) {
    return routeError(error);
  }
}
