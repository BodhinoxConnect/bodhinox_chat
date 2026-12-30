// Instagram API with Unified Login. The way to connect an Instagram account on
// newer Meta apps, which cannot use "API setup with Instagram login". It needs
// INSTAGRAM_UNIFIED_CONFIG_ID (unifiedLoginConfig() !== null); while that is
// unset every function refuses with instagram_not_enabled before any database
// or Meta work.
//
// Flow (all admin, same workspace and session throughout):
//   1. startUnifiedLogin: the Facebook Login for Business dialog URL for the
//      configuration (or, when asked, the Page workaround configuration) plus a
//      signed, httpOnly state cookie bound to the admin and workspace. Its own
//      key purpose, so an Instagram Login or Page login state never satisfies it.
//   2. completeUnifiedLogin (the callback): state check before any Meta call,
//      code -> system user token, granted permissions (debug_token), the client
//      business and the shared Instagram accounts. One shared account is
//      connected at once. Several: the token and the account list are sealed
//      (AES-GCM, ENCRYPTION_KEY) into a second httpOnly cookie, 10 minutes,
//      bound to the admin, workspace and this flow, for the choice.
//   3. listUnifiedChoices / connectUnifiedAccount: ids and usernames only; the
//      chosen id must be in the sealed list Meta returned, never trusted from
//      the client alone. connectUnifiedAccounts (v3.3-c) does several, one by one.
// Connecting: cross-workspace check (account_in_use), plan room, webhook
// subscription on graph.facebook.com, the linked Facebook Page's subscription
// (when the login shared it; Meta delivers the account's DMs only once the app
// is subscribed to that Page), then saveConnection with kind 'unified',
// the encrypted token, client_business_id and config_id. The token never
// reaches a browser API, a URL or a log.
import { subscribePageFor } from '@/lib/meta/page-subscription';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { PlanLimitError } from '@/lib/billing/entitlements';
import { decrypt, encrypt } from '@/lib/whatsapp/encryption';
import { missingScopes, unifiedLoginConfig, type UnifiedLoginConfig } from './config';
import {
  asWorker, metaFailure, ownerOf, requireAdmin, requireEntitled, requireRoomUnlessHeld, saveConnection, webhookFieldsFor,
  type InstagramActor, type InstagramAccountStatus,
} from './connection';
import { InstagramError, type UnifiedConnectCode } from './errors';
import {
  buildUnifiedLoginUrl, exchangeUnifiedCode, getClientBusinessId, inspectUnifiedToken, listAssignedInstagramAccounts,
  linkedPage, onConnection, scopesFromUnifiedPermissions, subscribe, unsubscribe,
  type AssignedInstagramAccount, type FacebookPageLink,
} from './graph';

/** State cookie of the Unified Login round trip (path /api/instagram/unified, 10 minutes). */
export const UNIFIED_STATE_COOKIE = 'bx_ig_un_state';
/** The sealed token cookie that carries the admin from the callback to the account choice. */
export const UNIFIED_PICK_COOKIE = 'bx_ig_un_pick';
export const UNIFIED_COOKIE_PATH = '/api/instagram/unified';
export const UNIFIED_TTL_MS = 10 * 60_000;
/** Where the callback sends the admin back to (the Settings section mounting the Instagram card). */
export const UNIFIED_SETTINGS_PATH = '/settings?tab=instagram';
/** A system user token that never expires is stored with this far-future expiry, so nothing treats it as expiring. */
const NEVER_EXPIRES_MS = 10 * 365 * 24 * 60 * 60_000;
/** At most this many shared accounts are offered (and sealed into the pick cookie). */
export const MAX_CHOICES = 20;
/** connectUnifiedAccounts starts no further account after this long (each one can need several Meta calls). */
const CONNECT_MANY_MS = 60_000;

function requireConfig(): UnifiedLoginConfig {
  const config = unifiedLoginConfig();
  if (!config) throw new InstagramError('instagram_not_enabled');
  return config;
}

// ---------------------------------------------------------------- signed state cookie

export interface UnifiedLoginState {
  nonce: string;
  accountId: string;
  userId: string;
  expiresAt: number;
  /** The configuration the dialog was opened with (the main one or the Page workaround). */
  configId: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NONCE = /^[A-Za-z0-9_-]{32,64}$/;
const NUMERIC_ID = /^\d{1,32}$/;
const stateKey = (secret: string) => createHmac('sha256', secret).update('bodhinox:instagram:unified-login-state:v1').digest();
const sign = (secret: string, body: string) => createHmac('sha256', stateKey(secret)).update(body).digest('base64url');

function safeEqualText(a: string, b: string): boolean {
  const left = Buffer.from(a), right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export function signUnifiedState(secret: string, state: UnifiedLoginState): string {
  const body = Buffer.from(JSON.stringify({
    n: state.nonce, a: state.accountId, u: state.userId, e: state.expiresAt, c: state.configId,
  })).toString('base64url');
  return `${body}.${sign(secret, body)}`;
}

/** Null when missing, tampered or malformed (expiry is checked by the caller). */
export function readUnifiedState(secret: string, cookie: string | null | undefined): UnifiedLoginState | null {
  if (!cookie || cookie.length > 2000) return null;
  const [body, mac, extra] = cookie.split('.');
  if (!body || !mac || extra !== undefined || !safeEqualText(mac, sign(secret, body))) return null;
  try {
    const raw = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Record<string, unknown>;
    const state: UnifiedLoginState = {
      nonce: String(raw.n ?? ''), accountId: String(raw.a ?? ''), userId: String(raw.u ?? ''), expiresAt: Number(raw.e),
      configId: String(raw.c ?? ''),
    };
    if (!NONCE.test(state.nonce) || !UUID.test(state.accountId) || !UUID.test(state.userId) || !Number.isFinite(state.expiresAt)
      || !NUMERIC_ID.test(state.configId)) return null;
    return state;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- diagnostics

/**
 * One log line per Unified Login outcome, so a failed connect can be traced: the step, our fixed code and
 * Meta's error ids (HTTP status, code, subcode, type, fbtrace_id). Never a token, an account id, a username
 * or Meta's message text.
 */
export function logUnified(event: string, fields: Record<string, unknown>, error?: unknown): void {
  const meta = error instanceof MetaApiError
    ? { metaHttpStatus: error.httpStatus, metaCode: error.code, metaSubcode: error.subcode, metaType: error.type, fbtraceId: error.fbtraceId }
    : error === undefined ? {} : { errorName: error instanceof Error ? error.name : 'unknown' };
  console.warn(`[instagram] unified ${event}`, JSON.stringify({ ...fields, ...meta }));
}

// ---------------------------------------------------------------- sealed pick cookie

interface UnifiedGrant {
  token: string;
  /** Token expiry (ms), or null when it never expires. */
  tokenExpiresAt: number | null;
  scopes: string[];
  clientBusinessId: string | null;
  configId: string;
}

interface UnifiedPick extends UnifiedGrant {
  accountId: string;
  userId: string;
  expiresAt: number;
  accounts: AssignedInstagramAccount[];
}

/** AES-GCM seal (tampering fails the decrypt), marked as this flow's and bound to the admin and workspace. */
export function sealUnifiedPick(pick: UnifiedPick): string {
  return encrypt(JSON.stringify({
    p: 'unified', a: pick.accountId, u: pick.userId, e: pick.expiresAt, t: pick.token, x: pick.tokenExpiresAt, s: pick.scopes,
    b: pick.clientBusinessId, c: pick.configId, l: pick.accounts.map((acc) => [acc.id, acc.username]),
  }));
}

/** The pick for this admin and workspace, or null (missing, tampered, expired, someone else's, another flow's). */
export function openUnifiedPick(actor: InstagramActor, cookie: string | null | undefined, now = Date.now()): UnifiedPick | null {
  if (!cookie || cookie.length > 3800) return null;
  try {
    const raw = JSON.parse(decrypt(cookie)) as Record<string, unknown>;
    if (raw.p !== 'unified' || raw.a !== actor.accountId || raw.u !== actor.userId || typeof raw.t !== 'string' || !raw.t) return null;
    const expiresAt = Number(raw.e);
    if (!Number.isFinite(expiresAt) || expiresAt < now) return null;
    if (typeof raw.c !== 'string' || !NUMERIC_ID.test(raw.c)) return null;
    const scopes = Array.isArray(raw.s) ? raw.s.filter((s): s is string => typeof s === 'string').slice(0, 20) : [];
    const accounts = (Array.isArray(raw.l) ? raw.l : []).slice(0, MAX_CHOICES).flatMap((entry): AssignedInstagramAccount[] => {
      if (!Array.isArray(entry) || typeof entry[0] !== 'string' || !NUMERIC_ID.test(entry[0])) return [];
      return [{ id: entry[0], username: typeof entry[1] === 'string' ? entry[1].slice(0, 64) : null }];
    });
    return {
      accountId: actor.accountId, userId: actor.userId, expiresAt, token: raw.t,
      tokenExpiresAt: typeof raw.x === 'number' && Number.isFinite(raw.x) ? raw.x : null, scopes,
      clientBusinessId: typeof raw.b === 'string' && NUMERIC_ID.test(raw.b) ? raw.b : null, configId: raw.c, accounts,
    };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- start

export interface UnifiedLoginStart { url: string; stateCookie: string }

/**
 * Admin: the Facebook Login for Business dialog URL and the signed state cookie. `page` asks for Meta's Page
 * workaround configuration (also shares the linked Facebook Page); refused when it is not configured. The plan
 * check runs before the redirect.
 */
export async function startUnifiedLogin(actor: InstagramActor, options: { page?: boolean } = {}): Promise<UnifiedLoginStart> {
  const config = requireConfig();
  requireAdmin(actor);
  const configId = options.page ? config.pageConfigId : config.configId;
  if (!configId) throw new InstagramError('invalid_request');
  await requireEntitled(actor.accountId);
  const nonce = randomBytes(24).toString('base64url');
  const url = buildUnifiedLoginUrl(config, { state: nonce, configId });
  const stateCookie = signUnifiedState(config.appSecret, {
    nonce, accountId: actor.accountId, userId: actor.userId, expiresAt: Date.now() + UNIFIED_TTL_MS, configId,
  });
  return { url, stateCookie };
}

// ---------------------------------------------------------------- callback

export type UnifiedLoginOutcome = { instagramAccountId: string } | { pickCookie: string };

/**
 * The callback: the state matches the cookie, this admin and this workspace before any Meta call; then code ->
 * system user token, its permissions, the client business and the shared accounts. One shared account is
 * connected at once; several give the sealed cookie for the choice. No shared account, or no messaging
 * permission: instagram_permission_missing.
 */
export async function completeUnifiedLogin(actor: InstagramActor,
  input: { state: string | null; cookieState: string | null; code: string | null }): Promise<UnifiedLoginOutcome> {
  const config = requireConfig();
  requireAdmin(actor);
  const state = readUnifiedState(config.appSecret, input.cookieState);
  if (!state || !input.state || !safeEqualText(input.state, state.nonce) || state.accountId !== actor.accountId
    || state.userId !== actor.userId || state.expiresAt < Date.now())
    throw new InstagramError('state_mismatch');
  // The configuration must still be one of ours (an unset Page configuration no longer counts).
  if (state.configId !== config.configId && state.configId !== config.pageConfigId) throw new InstagramError('state_mismatch');
  if (!input.code || input.code.length > 2048 || !/^[A-Za-z0-9_.~#-]+$/.test(input.code)) throw new InstagramError('invalid_request');
  await requireEntitled(actor.accountId);

  const pageConfig = state.configId === config.pageConfigId;
  let grant: UnifiedGrant;
  let accounts: AssignedInstagramAccount[];
  let permissions: string[] = [];
  let step = 'code_exchange';
  try {
    const { accessToken } = await exchangeUnifiedCode(config, input.code);
    step = 'debug_token';
    const facts = await inspectUnifiedToken(config, accessToken);
    permissions = [...facts.permissions];
    step = 'client_business';
    const clientBusinessId = await getClientBusinessId(accessToken);
    grant = {
      token: accessToken, tokenExpiresAt: facts.expiresAt?.getTime() ?? null,
      scopes: scopesFromUnifiedPermissions(facts.permissions), clientBusinessId, configId: state.configId,
    };
    step = 'assigned_accounts';
    accounts = (await listAssignedInstagramAccounts(accessToken)).slice(0, MAX_CHOICES);
  } catch (error) {
    const failure = metaFailure(error);
    logUnified('login_failed', { step, code: failure.code, pageConfig, permissions }, error);
    throw failure;
  }
  const summary = { pageConfig, permissions, scopes: grant.scopes, sharedAccounts: accounts.length, business: grant.clientBusinessId !== null };
  if (grant.scopes.length === 0 || accounts.length === 0) {
    logUnified('login_failed', { step: 'shared_accounts', code: 'instagram_permission_missing', ...summary });
    throw new InstagramError('instagram_permission_missing');
  }
  logUnified('login_ok', summary);
  if (accounts.length === 1) return { instagramAccountId: await connectAssigned(actor, grant, accounts[0]) };
  return {
    pickCookie: sealUnifiedPick({
      ...grant, accountId: actor.accountId, userId: actor.userId, expiresAt: Date.now() + UNIFIED_TTL_MS, accounts,
    }),
  };
}

// ---------------------------------------------------------------- choose and connect

/** What the browser may know about a shared account: never a token. */
export interface UnifiedAccountChoice { instagramUserId: string; username: string | null }

/** Admin: the Instagram accounts shared through the login (from the sealed cookie; no Meta call). */
export function listUnifiedChoices(actor: InstagramActor, pickCookie: string | null): UnifiedAccountChoice[] {
  requireConfig();
  requireAdmin(actor);
  const pick = openUnifiedPick(actor, pickCookie);
  if (!pick) throw new InstagramError('state_mismatch');
  return pick.accounts.map((acc) => ({ instagramUserId: acc.id, username: acc.username }));
}

/** Admin: connect one of the shared accounts. The id must be in the list Meta returned for this login. */
export async function connectUnifiedAccount(actor: InstagramActor,
  input: { pickCookie: string | null; instagramUserId: string }): Promise<{ instagramAccountId: string }> {
  requireConfig();
  requireAdmin(actor);
  if (!NUMERIC_ID.test(input.instagramUserId)) throw new InstagramError('invalid_request');
  const pick = openUnifiedPick(actor, input.pickCookie);
  if (!pick) throw new InstagramError('state_mismatch');
  await requireEntitled(actor.accountId);
  const chosen = pick.accounts.find((acc) => acc.id === input.instagramUserId);
  if (!chosen) throw new InstagramError('not_found');
  return { instagramAccountId: await connectAssigned(actor, pick, chosen) };
}

export type UnifiedConnectResult =
  | { instagramUserId: string; ok: true; instagramAccountId: string }
  | { instagramUserId: string; ok: false; code: UnifiedConnectCode };

/**
 * Admin (v3.3-c): connect several of the shared accounts, one after another in the order they were listed. An id that
 * is not in the list Meta returned refuses the whole request before any Meta call; after that one account that fails
 * never undoes or stops the others. On a full plan connectAssigned refuses each new account before it calls Meta.
 */
export async function connectUnifiedAccounts(actor: InstagramActor,
  input: { pickCookie: string | null; instagramUserIds: string[] }): Promise<UnifiedConnectResult[]> {
  requireConfig();
  requireAdmin(actor);
  const ids = new Set(input.instagramUserIds);
  if (ids.size === 0 || ids.size > MAX_CHOICES || ids.size !== input.instagramUserIds.length || ![...ids].every((id) => NUMERIC_ID.test(id)))
    throw new InstagramError('invalid_request');
  const pick = openUnifiedPick(actor, input.pickCookie);
  if (!pick) throw new InstagramError('state_mismatch');
  await requireEntitled(actor.accountId);
  const chosen = pick.accounts.filter((acc) => ids.has(acc.id));
  if (chosen.length !== ids.size) throw new InstagramError('not_found');

  const stopAt = Date.now() + CONNECT_MANY_MS;
  const results: UnifiedConnectResult[] = [];
  for (const account of chosen) {
    if (Date.now() >= stopAt) {
      results.push({ instagramUserId: account.id, ok: false, code: 'not_tried' });
      continue;
    }
    try {
      results.push({ instagramUserId: account.id, ok: true, instagramAccountId: await connectAssigned(actor, pick, account) });
    } catch (error) {
      // connectAssigned logged a Meta failure itself; anything unexpected (a database error) is logged here.
      if (!(error instanceof InstagramError)) logUnified('connect_failed', { step: 'unexpected', code: 'meta_error' }, error);
      results.push({ instagramUserId: account.id, ok: false, code: error instanceof InstagramError ? error.code : 'meta_error' });
    }
  }
  return results;
}

/** Cross-workspace check, plan room, webhook subscription, then saveConnection (kind 'unified'). */
async function connectAssigned(actor: InstagramActor, grant: UnifiedGrant, account: AssignedInstagramAccount): Promise<string> {
  const owner = await ownerOf(actor.accountId, account.id);
  if (owner && owner !== actor.accountId) {
    logUnified('connect_failed', { step: 'owner_check', code: 'account_in_use' });
    throw new InstagramError('account_in_use');
  }
  // Pre-check the room before subscribing, so a full plan never subscribes; the transaction re-checks under its lock.
  await asWorker(actor.accountId, (tx) => requireRoomUnlessHeld(tx, actor.accountId, account.id))
    .catch((error) => {
      if (error instanceof PlanLimitError) {
        logUnified('connect_failed', { step: 'plan_room', code: 'limit_reached' });
        throw new InstagramError('limit_reached');
      }
      throw error;
    });

  const dmReady = missingScopes(grant.scopes, 'dm').length === 0;
  const status: InstagramAccountStatus = dmReady ? 'active' : 'permission_missing';
  let subscribed = false;
  let step = 'subscribe_account';
  const save = (page: FacebookPageLink | null, undoPage?: () => Promise<void>) => {
    step = 'save';
    // A no-Page account is saved as connected, but Meta may not deliver its DMs: the line says which case this was.
    logUnified('connect_ok', { status, subscribed, linkedPage: page !== null });
    return saveConnection(actor, {
      me: { userId: account.id, username: account.username, name: null },
      token: grant.token,
      expiresAt: new Date(grant.tokenExpiresAt ?? Date.now() + NEVER_EXPIRES_MS),
      scopes: grant.scopes,
      status,
      subscribed,
      kind: 'unified',
      facebookPageId: page?.pageId ?? null,
      clientBusinessId: grant.clientBusinessId,
      configId: grant.configId,
      release: async () => {
        await onConnection('unified', () => unsubscribe(account.id, grant.token));
        await undoPage?.();
      },
    });
  };
  if (dmReady) {
    try {
      await onConnection('unified', () => subscribe(account.id, grant.token, webhookFieldsFor(grant.scopes)));
      subscribed = true;
      step = 'linked_page';
      const page = await linkedPage(grant.token, account.id);
      step = 'subscribe_page';
      // Saved while the Page is still locked, so a disconnect elsewhere sees this account and leaves its fields alone.
      if (page) return await subscribePageFor(actor.accountId, page, 'unified', (undo) => save(page, undo));
    } catch (error) {
      if (step === 'save') throw error;
      // An account this workspace already holds keeps its subscription: its messages still arrive on the old login.
      // Asked again now: another request (a second try while the first still runs) may have connected it meanwhile. When unsure, keep it.
      if (subscribed && !owner && await ownerOf(actor.accountId, account.id).catch(() => 'unknown') === null)
        await onConnection('unified', () => unsubscribe(account.id, grant.token)).catch(() => undefined);
      const failure = metaFailure(error);
      logUnified('connect_failed', { step, code: failure.code }, error);
      throw failure;
    }
  }
  return save(null);
}
