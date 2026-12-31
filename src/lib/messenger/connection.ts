// Connecting Facebook Pages for Messenger (v2.3-f). While messengerConfig() is null every function refuses with not_found
// before any database or Meta work.
//
//   1. startLogin: the Facebook Login for Business dialog and a signed state cookie of this admin and workspace.
//   2. completeLogin (the callback): state check before any Meta call, code -> login token, permissions; the token is sealed
//      (AES-GCM) into a second httpOnly cookie for 10 minutes. Pages are always chosen, also when only one was shared.
//   3. listChoices / connectPages: Pages and their tokens come from Meta's own list each time, never from the browser.
//
// A Page is one live workspace's (messenger_pages_live_page). It is stored inside subscribePageFor, while the Page is
// locked, so Meta's refusal leaves the stored connection as it was and a refused save takes the fields back.
// Tokens are encrypted, read and written as the worker only, and never in an answer, a URL, an audit entry or a log.
import { randomBytes } from 'node:crypto';
import { hasMinRole } from '@/lib/auth/roles';
import { isOwnOAuthAnswer, type PendingOAuthState } from '@/lib/auth/oauth-answer';
import { PlanLimitError, requireFeature } from '@/lib/billing/entitlements';
import { requireMessengerPageRoom } from '@/lib/billing/limits';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { asWorker, isUniqueViolation, readToken, type InstagramActor } from '@/lib/instagram/connection';
import { InstagramError } from '@/lib/instagram/errors';
import { isMetaThrottle, isMetaTokenInvalid, metaErrorCode } from '@/lib/instagram/graph';
import { openPick, readPageLoginState, sealPick, signPageLoginState } from '@/lib/instagram/page-login';
import { isPermissionRefusal, releasePageFor, subscribePageFor } from '@/lib/meta/page-subscription';
import { auditTx } from '@/lib/payments/ledger';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { encrypt } from '@/lib/whatsapp/encryption';
import { messengerConfig, type MessengerConfig } from './config';
import { MessengerError } from './errors';
import { buildMessengerLoginUrl, exchangeMessengerCode, inspectToken, listSharedPages, MESSENGER_PERMISSIONS, type SharedPage } from './graph';

export type MessengerActor = InstagramActor;
export type MessengerPageStatus = 'active' | 'token_invalid' | 'permission_missing' | 'disconnected';

/** State cookie of the Facebook round trip, and the sealed login token that carries the admin to the choice of Pages. */
export const MESSENGER_STATE_COOKIE = 'bx_ms_state';
export const MESSENGER_PICK_COOKIE = 'bx_ms_pick';
export const MESSENGER_COOKIE_PATH = '/api/messenger';
export const MESSENGER_TTL_MS = 10 * 60_000;
/** Where the callback sends the admin back to. */
export const MESSENGER_SETTINGS_PATH = '/settings?tab=messenger';
/** At most this many Pages in one connect call: each takes several Meta calls. */
export const MAX_PAGES_PER_CONNECT = 10;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function requireConfig(): MessengerConfig {
  const config = messengerConfig();
  if (!config) throw new MessengerError('not_found');
  return config;
}

function requireAdmin(actor: MessengerActor): void {
  if (!hasMinRole(actor.role, 'admin')) throw new MessengerError('forbidden');
}

/** A failed Meta step -> its fixed code. The log line has the step and Meta's codes: no token, id, name or text. */
function metaFailure(step: string, error: unknown): MessengerError {
  if (error instanceof MessengerError) return error;
  if (error instanceof InstagramError && error.code === 'page_busy') return new MessengerError('page_busy');
  console.error('[messenger] Meta call failed', JSON.stringify({ step, code: metaErrorCode(error),
    ...(error instanceof MetaApiError ? { status: error.httpStatus, trace: error.fbtraceId } : { name: error instanceof Error ? error.name : 'unknown' }) }));
  if (isMetaTokenInvalid(error)) return new MessengerError('messenger_token_invalid');
  if (isMetaThrottle(error)) return new MessengerError('rate_limited');
  return new MessengerError(isPermissionRefusal(error) ? 'messenger_permission_missing' : 'meta_error');
}

// ---------------------------------------------------------------- login

// Both cookies are the Instagram Page login's (signed state, sealed token) under a purpose of their own, so one flow's
// cookie never satisfies the other.
const stateSecret = (config: MessengerConfig) => `messenger:${config.appSecret}`;
const pickOwner = (actor: MessengerActor): MessengerActor => ({ ...actor, accountId: `messenger:${actor.accountId}` });

/** The sign-in under way, or null (missing, changed or another flow's). The caller checks whose it is and its age. */
export const readLoginState = (config: MessengerConfig, cookie: string | null): PendingOAuthState | null =>
  readPageLoginState(stateSecret(config), cookie);

/** Admin: the Facebook dialog URL and the state cookie. The plan is checked before the person leaves. */
export async function startLogin(actor: MessengerActor): Promise<{ url: string; stateCookie: string }> {
  const config = requireConfig();
  requireAdmin(actor);
  await asWorker(actor.accountId, (tx) => requireFeature(tx, actor.accountId, 'messenger'));
  const nonce = randomBytes(24).toString('base64url');
  return {
    url: buildMessengerLoginUrl(config, nonce),
    stateCookie: signPageLoginState(stateSecret(config), {
      nonce, accountId: actor.accountId, userId: actor.userId, expiresAt: Date.now() + MESSENGER_TTL_MS,
    }),
  };
}

/** The callback: the sealed cookie for the choice of Pages. */
export async function completeLogin(actor: MessengerActor,
  input: { state: string | null; cookieState: string | null; code: string | null }): Promise<{ pickCookie: string }> {
  const config = requireConfig();
  requireAdmin(actor);
  if (!isOwnOAuthAnswer(actor, input.state, readLoginState(config, input.cookieState))) throw new MessengerError('state_mismatch');
  if (!input.code || input.code.length > 2048 || !/^[A-Za-z0-9_.~#-]+$/.test(input.code)) throw new MessengerError('invalid_request');
  await asWorker(actor.accountId, (tx) => requireFeature(tx, actor.accountId, 'messenger'));
  const { token, permissions } = await exchangeMessengerCode(config, input.code).catch((error) => { throw metaFailure('login', error); });
  if (missingPermissions(permissions).length) throw new MessengerError('messenger_permission_missing');
  return { pickCookie: sealPick({ accountId: pickOwner(actor).accountId, userId: actor.userId, expiresAt: Date.now() + MESSENGER_TTL_MS,
    // The cookie keeps 20: the ones a Page needs come first.
    userToken: token, scopes: [...new Set([...MESSENGER_PERMISSIONS, ...permissions])] }) };
}

const missingPermissions = (granted: readonly string[]): string[] => MESSENGER_PERMISSIONS.filter((p) => !granted.includes(p));

// ---------------------------------------------------------------- choose and connect

async function sharedPages(actor: MessengerActor, pickCookie: string | null): Promise<{ pages: SharedPage[]; scopes: string[] }> {
  requireConfig();
  requireAdmin(actor);
  const pick = openPick(pickOwner(actor), pickCookie);
  if (!pick) throw new MessengerError('state_mismatch');
  return { pages: await listSharedPages(pick.userToken).catch((error) => { throw metaFailure('pages', error); }), scopes: pick.scopes };
}

/** What the browser may know about a shared Page: never a token. `connectable` is false while a task on it is missing. */
export interface PageChoice { pageId: string; name: string | null; connectable: boolean; missingTasks: string[] }

/** Admin: the Pages shared in the login. */
export async function listChoices(actor: MessengerActor, pickCookie: string | null): Promise<PageChoice[]> {
  return (await sharedPages(actor, pickCookie)).pages.map(({ pageId, name, pageToken, missingTasks }) =>
    ({ pageId, name, connectable: pageToken !== null && !missingTasks.length, missingTasks }));
}

export interface ConnectOutcome {
  /** messenger_pages ids, by Facebook Page id. */
  connected: { id: string; pageId: string }[];
  /** `plan_limit`: the plan has no room (or no Messenger) for this Page. */
  failed: { pageId: string; code: MessengerError['code'] | 'plan_limit' }[];
}

/** Admin: connects (or reconnects) the chosen Pages one after another. A Page that fails does not stop the others. */
export async function connectPages(actor: MessengerActor, input: { pickCookie: string | null; pageIds: readonly string[] }): Promise<ConnectOutcome> {
  const { pages, scopes } = await sharedPages(actor, input.pickCookie);
  const outcome: ConnectOutcome = { connected: [], failed: [] };
  for (const pageId of new Set(input.pageIds)) {
    try {
      const page = pages.find((p) => p.pageId === pageId);
      if (!page) throw new MessengerError('not_found');
      outcome.connected.push({ id: await connectPage(actor, page, scopes), pageId });
    } catch (error) {
      if (!(error instanceof MessengerError) && !(error instanceof PlanLimitError))
        console.error('[messenger] Page not connected', error instanceof Error ? error.name : 'unknown');
      outcome.failed.push({ pageId, code: error instanceof PlanLimitError ? 'plan_limit' : error instanceof MessengerError ? error.code : 'save_failed' });
    }
  }
  return outcome;
}

/** The Page is free or already ours, and the plan has Messenger and room for it. */
async function admitTx(tx: TenantTransaction, accountId: string, pageId: string): Promise<void> {
  const [row] = await tx.$queryRaw<{ owner: string | null }[]>`SELECT crm_messenger_page_owner(${pageId})::text AS owner`;
  if (row?.owner && row.owner !== accountId) throw new MessengerError('page_in_use');
  await requireFeature(tx, accountId, 'messenger');
  await requireMessengerPageRoom(tx, accountId, pageId);
}

async function connectPage(actor: MessengerActor, page: SharedPage, scopes: readonly string[]): Promise<string> {
  const { pageId, pageToken } = page;
  if (!pageToken || page.missingTasks.length) throw new MessengerError('messenger_permission_missing');
  // Asked before Meta too, so a Page that cannot be connected is never subscribed.
  await asWorker(actor.accountId, (tx) => admitTx(tx, actor.accountId, pageId));
  let saving = false, savedId: string | null = null;
  try {
    return await subscribePageFor(actor.accountId, { pageId, pageToken }, 'messenger', async (undo) => {
      saving = true;
      try {
        return (savedId = await asWorker(actor.accountId, (tx) => savePageTx(tx, actor, { pageId, pageToken, name: page.name, scopes })));
      } catch (error) {
        // Gives up only what no live connection needs: a Page we held before, or another workspace now holds, keeps all.
        await undo().catch((failure) => metaFailure('undo', failure));
        throw error;
      }
    });
  } catch (error) {
    // The Page is stored; only the transaction that held its lock ended badly.
    if (savedId) {
      console.error('[messenger] Page lock ended badly after the save', error instanceof Error ? error.name : 'unknown');
      return savedId;
    }
    // Another workspace connected the Page since the check above (messenger_pages_live_page).
    if (isUniqueViolation(error)) throw new MessengerError('page_in_use');
    throw saving ? error : metaFailure('subscribe', error);
  }
}

/** Reconnecting reuses the row of (workspace, Page), so its chats, people and member access stay with it. */
async function savePageTx(tx: TenantTransaction, actor: MessengerActor,
  page: { pageId: string; pageToken: string; name: string | null; scopes: readonly string[] }): Promise<string> {
  await admitTx(tx, actor.accountId, page.pageId);
  const [row] = await tx.$queryRaw<{ id: string }[]>`
    INSERT INTO messenger_pages(account_id, page_id, page_name, page_token_enc, scopes, status, webhook_subscribed_at, connected_by_user_id)
    VALUES(${actor.accountId}::uuid, ${page.pageId}, ${page.name}, ${encrypt(page.pageToken)}, ${[...page.scopes]}::text[], 'active', now(), ${actor.userId}::uuid)
    ON CONFLICT (account_id, page_id) DO UPDATE SET page_name=COALESCE(EXCLUDED.page_name, messenger_pages.page_name),
      page_token_enc=EXCLUDED.page_token_enc, scopes=EXCLUDED.scopes, status='active', webhook_subscribed_at=now(), last_error_code=NULL,
      connected_by_user_id=EXCLUDED.connected_by_user_id, connected_at=now(), disconnected_at=NULL
    RETURNING id::text AS id`;
  await auditTx(tx, actor.accountId, actor.userId, 'messenger.connect', row.id, { pageId: page.pageId });
  return row.id;
}

// ---------------------------------------------------------------- view

/** What settings may show: never the token. Dates are ISO strings. */
export interface MessengerPageView {
  id: string;
  pageId: string;
  name: string | null;
  status: MessengerPageStatus;
  /** Meta permissions the connection lacks (status permission_missing). */
  missingPermissions: string[];
  connectedAt: string;
  disconnectedAt: string | null;
  lastWebhookAt: string | null;
  lastErrorCode: string | null;
}

interface PageRow {
  id: string; page_id: string; page_name: string | null; status: MessengerPageStatus; scopes: string[]; connected_at: Date;
  disconnected_at: Date | null; last_webhook_at: Date | null; last_error_code: string | null;
}

/** Any member: the workspace's Pages, live ones first (app role: the token column is not readable). */
export async function listPages(actor: MessengerActor, id: string | null = null): Promise<MessengerPageView[]> {
  requireConfig();
  const rows = await withTenant(actor, (tx) => tx.$queryRaw<PageRow[]>`
    SELECT id::text AS id, page_id, page_name, status, scopes, connected_at, disconnected_at, last_webhook_at, last_error_code
    FROM messenger_pages WHERE account_id=${actor.accountId}::uuid AND (${id}::uuid IS NULL OR id=${id}::uuid)
    ORDER BY (status='disconnected'), page_name, id LIMIT 500`);
  return rows.map((row) => ({
    id: row.id, pageId: row.page_id, name: row.page_name, status: row.status,
    missingPermissions: row.status === 'disconnected' ? [] : missingPermissions(row.scopes),
    connectedAt: row.connected_at.toISOString(), disconnectedAt: row.disconnected_at?.toISOString() ?? null,
    lastWebhookAt: row.last_webhook_at?.toISOString() ?? null, lastErrorCode: row.last_error_code,
  }));
}

async function getPage(actor: MessengerActor, id: string): Promise<MessengerPageView> {
  const [view] = UUID.test(id) ? await listPages(actor, id) : [];
  if (!view) throw new MessengerError('not_found');
  return view;
}

// ---------------------------------------------------------------- health and disconnect

const loadToken = (accountId: string, id: string) => asWorker(accountId, async (tx) => (await tx.$queryRaw<{ enc: string | null }[]>`
  SELECT page_token_enc AS enc FROM messenger_pages WHERE account_id=${accountId}::uuid AND id=${id}::uuid`)[0]?.enc ?? null);

/**
 * Admin, "Check now": asks Meta whether the Page token still works and what it may do. Saved only while the row still has
 * the token that was checked, so a reconnect meanwhile is never marked broken. When Meta does not answer, the state stays.
 */
export async function checkPage(actor: MessengerActor, id: string): Promise<MessengerPageView> {
  const config = requireConfig();
  requireAdmin(actor);
  const page = await getPage(actor, id);
  const enc = await loadToken(actor.accountId, id);
  if (page.status === 'disconnected' || !enc) return getPage(actor, id);
  const token = readToken({ access_token_enc: enc });
  let next: MessengerPageStatus = 'token_invalid', errorCode: string | null = null, scopes: string[] | null = null;
  if (token) {
    const facts = await inspectToken(config, token).catch((error) => {
      const failure = metaFailure('health', error);
      throw failure.code === 'rate_limited' ? failure : new MessengerError('meta_error');
    });
    errorCode = facts.errorCode?.slice(0, 32) ?? null;
    if (facts.valid && (!facts.pageId || facts.pageId === page.pageId)) {
      scopes = facts.permissions;
      next = missingPermissions(scopes).length ? 'permission_missing' : 'active';
    }
  }
  await asWorker(actor.accountId, (tx) => tx.$executeRaw`UPDATE messenger_pages SET status=${next}, last_error_code=${errorCode},
      scopes=COALESCE(${scopes}::text[], scopes)
    WHERE account_id=${actor.accountId}::uuid AND id=${id}::uuid AND page_token_enc=${enc}`);
  return getPage(actor, id);
}

/**
 * Admin: ends the connection and clears its token; chats, people and member access stay. The Page gives up the fields
 * nothing else needs, as far as Meta answers: a dead token or an outage never keeps a Page connected.
 */
export async function disconnectPage(actor: MessengerActor, id: string): Promise<MessengerPageView> {
  requireConfig();
  requireAdmin(actor);
  const page = await getPage(actor, id);
  const enc = await loadToken(actor.accountId, id);
  const pageToken = readToken({ access_token_enc: enc });
  let ended = false;
  const end = async () => (ended = await asWorker(actor.accountId, async (tx) => {
    const changed = await tx.$executeRaw`UPDATE messenger_pages SET status='disconnected', page_token_enc=NULL, webhook_subscribed_at=NULL,
        disconnected_at=now()
      WHERE account_id=${actor.accountId}::uuid AND id=${id}::uuid AND status<>'disconnected'`;
    if (changed) await auditTx(tx, actor.accountId, actor.userId, 'messenger.disconnect', id, { pageId: page.pageId });
    return changed > 0;
  }));
  try {
    if (pageToken) await releasePageFor(actor.accountId, { pageId: page.pageId, pageToken }, 'messenger', null, end);
    else await end();
  } catch (error) {
    if (ended) metaFailure('release', error); // Logged only.
    else throw error instanceof InstagramError ? metaFailure('release', error) : error;
  }
  return getPage(actor, id);
}
