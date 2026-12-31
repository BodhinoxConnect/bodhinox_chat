// Per-member inbox preferences: saved views and favourite quick replies.
// Every query runs inside withTenant as the live member; the own_rows RLS
// policies scope both tables to (account_id, user_id) and the explicit
// user_id filters below repeat that so a policy change cannot widen reads.
// A03 (INBOX_FIND_TOOLS_ENABLED): a view can be shared with the team, in a
// folder, and one shared view is the team default. The rules are here and in
// the policies of 20270413200000. Off: each member sees only their own views.

import { NextResponse } from 'next/server';
import { toErrorResponse } from '@/lib/auth/account';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { hasMinRole } from '@/lib/auth/roles';
import { getT } from '@/lib/i18n/translate';
import { loadChannelAccess, type ChannelAccess } from './channel-access';
import { findToolsEnabled } from './find-tools';
import { maskPhonesInText } from './masking';
import { phoneQueryDigits } from './search';
import {
  isUuid,
  MAX_SAVED_FILTERS,
  MAX_SHARED_VIEWS,
  parseInboxFilters,
  parseSavedFilterName,
  parseViewFolder,
  type InboxFilters,
  type SavedFilter,
} from './saved-filters';

const t = getT('Api');
const MAX_POSITION = 10_000;

/** Per-member write budget for saved views and favourites. */
export const PREFERENCE_WRITE_LIMIT = { limit: 60, windowMs: 60_000 };

/** Input errors carry a safe message and an HTTP status. */
export class InboxPreferenceError extends Error {
  constructor(message: string, readonly status: 400 | 403 | 404 | 409, readonly code?: string) {
    super(message);
    this.name = 'InboxPreferenceError';
  }
}

/** 400/403/404/409 with the safe message (and a code for the A03 rules); anything else goes through toErrorResponse. */
export function inboxPreferenceErrorResponse(error: unknown): NextResponse {
  if (error instanceof InboxPreferenceError)
    return NextResponse.json({ error: error.message, ...(error.code ? { code: error.code } : {}) }, { status: error.status });
  return toErrorResponse(error);
}

/** `customRole` as on AccountContext: with one, `role` is only the level in chats, which never makes a team default. */
export type ViewContext = TenantContext & { customRole?: object };
type Member = ViewContext & { userId: string };

function member(ctx: ViewContext): Member {
  if (!ctx.userId) throw new Error('A member identity is required');
  return ctx as Member;
}

const atLeast = (me: Member, role: 'agent' | 'admin') => !!me.role && hasMinRole(me.role, role);
const mayShare = (me: Member) => atLeast(me, 'agent');
const maySetDefault = (me: Member) => atLeast(me, 'admin') && !me.customRole;

type Row = {
  id: string; user_id: string; name: string; filters: unknown; position: number; created_at: Date;
  shared: boolean; folder: string | null; is_default: boolean;
};

const toDto = (row: Row, me: Member): SavedFilter => ({
  id: row.id,
  name: row.name,
  filters: parseInboxFilters(row.filters),
  position: row.position,
  created_at: row.created_at.toISOString(),
  ...(findToolsEnabled() ? {
    shared: row.shared,
    folder: row.folder,
    is_default: row.is_default,
    mine: row.user_id === me.userId,
    // A maker who may no longer share can still unshare or delete their view (`mine`), not change it.
    can_edit: row.is_default ? maySetDefault(me) : row.user_id === me.userId ? !row.shared || mayShare(me) : atLeast(me, 'admin'),
  } : {}),
});

const select = {
  id: true, user_id: true, name: true, filters: true, position: true, created_at: true, shared: true, folder: true, is_default: true,
} as const;

/** The views this member can have: their own and, while the switch is on, the shared ones. */
const readable = (me: Member) => ({
  account_id: me.accountId,
  ...(findToolsEnabled() ? { OR: [{ user_id: me.userId }, { shared: true }] } : { user_id: me.userId }),
});

/** Another member's shared view for a number, Instagram account, website chat or Messenger this member may not use is not there for them. */
function mayUse(access: ChannelAccess, row: Row, me: Member): boolean {
  if (!access.restricted || row.user_id === me.userId) return true;
  const { numberId, instagramAccountId, channel } = parseInboxFilters(row.filters);
  return (!isUuid(numberId) || access.whatsapp.has(numberId))
    && (!isUuid(instagramAccountId) || access.instagram.has(instagramAccountId))
    && (channel !== 'webchat' || access.webchat)
    && (channel !== 'messenger' || access.messenger.size > 0);
}

export async function listSavedFilters(ctx: ViewContext): Promise<SavedFilter[]> {
  const me = member(ctx);
  const rows = await withTenant(me, async (tx) => {
    const found = await tx.saved_filters.findMany({
      where: readable(me),
      orderBy: [{ position: 'asc' }, { created_at: 'asc' }],
      select,
    });
    if (!found.some((row) => row.user_id !== me.userId)) return found;
    const access = await loadChannelAccess(tx, me);
    // The member's own views first, in their order, as before sharing.
    const others = found.filter((row) => row.user_id !== me.userId && mayUse(access, row, me));
    return [...found.filter((row) => row.user_id === me.userId), ...others];
  });
  return rows.map((row) => toDto(row, me));
}

/** What the member may do with views, for the inbox; nothing while the switch is off. */
export function viewRights(ctx: ViewContext): { can_share?: boolean; can_set_default?: boolean } {
  const me = member(ctx);
  return findToolsEnabled() ? { can_share: mayShare(me), can_set_default: maySetDefault(me) } : {};
}

type Sharing = { shared?: boolean; folder?: string | null };

/** `shared` and `folder`; read only while the switch is on, ignored like every unknown key while it is off. */
function parseSharing(input: Record<string, unknown>): Sharing {
  const out: Sharing = {};
  if (!findToolsEnabled()) return out;
  if ('shared' in input) out.shared = parseFlag(input.shared);
  if ('folder' in input) {
    const folder = parseViewFolder(input.folder);
    if (folder === undefined) throw new InboxPreferenceError('A folder name has 1 to 40 characters.', 400, 'folder_invalid');
    out.folder = folder;
  }
  return out;
}

function parseFlag(value: unknown): boolean {
  if (typeof value !== 'boolean') throw new InboxPreferenceError('Expected true or false.', 400, 'invalid_request');
  return value;
}

/** Sharing, unsharing and the team default of one workspace happen one at a time, so the limits hold. */
const lockWorkspaceViews = (tx: TenantTransaction, me: Member) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('saved_filters_shared'), hashtext(${me.accountId}))`;

type Shareable = { name: string; folder?: string | null; filters: InboxFilters };

/** Who may share, and what: some members see masked numbers, so no view that searches for one or is named after one. */
function assertShareable(me: Member, { name, folder, filters }: Shareable): void {
  if (!mayShare(me)) throw new InboxPreferenceError('Your role cannot share views.', 403, 'share_forbidden');
  if (phoneQueryDigits(filters.search) || [filters.search, filters.company ?? '', filters.customField?.value ?? '', name, folder ?? ''].some((text) => maskPhonesInText(text) !== text))
    throw new InboxPreferenceError('A view with a phone number in its search, filters, name or folder cannot be shared.', 400, 'phone_search');
}

async function assertRoomForShared(tx: TenantTransaction, me: Member): Promise<void> {
  if (await tx.saved_filters.count({ where: { account_id: me.accountId, shared: true } }) >= MAX_SHARED_VIEWS)
    throw new InboxPreferenceError(`A workspace holds at most ${MAX_SHARED_VIEWS} shared views.`, 409, 'shared_limit');
}

/** The view, if this member may change it: 404 when it is not there for them, 403 when it is but is not theirs to change. */
async function changeable(tx: TenantTransaction, me: Member, id: string): Promise<Row> {
  await lockWorkspaceViews(tx, me);
  const row = await tx.saved_filters.findFirst({ where: { id, ...readable(me) }, select });
  if (!row || !mayUse(await loadChannelAccess(tx, me), row, me)) throw new InboxPreferenceError(t('savedFilters.notFound'), 404);
  if (row.is_default && !maySetDefault(me)) throw defaultForbidden();
  if (row.user_id !== me.userId && !atLeast(me, 'admin')) throw viewForbidden();
  return row;
}

const defaultForbidden = () => new InboxPreferenceError('Only owners and admins change the team default.', 403, 'default_forbidden');
const viewForbidden = () => new InboxPreferenceError('Only the member who made this view can do that.', 403, 'view_forbidden');

/** Validates a create body: `{ name, filters }`, and `shared` and `folder` (A03). */
export function parseSavedFilterCreate(body: unknown): { name: string; filters: InboxFilters } & Sharing {
  const input = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const name = parseSavedFilterName(input.name);
  if (!name) throw new InboxPreferenceError(t('savedFilters.nameInvalid'), 400);
  if (!input.filters || typeof input.filters !== 'object' || Array.isArray(input.filters))
    throw new InboxPreferenceError(t('savedFilters.filtersInvalid'), 400);
  return { name, filters: parseInboxFilters(input.filters), ...parseSharing(input) };
}

export type SavedFilterPatch = { name?: string; filters?: InboxFilters; position?: number; is_default?: boolean } & Sharing;

/** Validates a patch body: any of `{ name, filters, position }`, and `shared`, `folder` and `is_default` (A03). */
export function parseSavedFilterPatch(body: unknown): SavedFilterPatch {
  const input = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const patch: SavedFilterPatch = parseSharing(input);
  if (findToolsEnabled() && 'is_default' in input) patch.is_default = parseFlag(input.is_default);
  if ('name' in input) {
    const name = parseSavedFilterName(input.name);
    if (!name) throw new InboxPreferenceError(t('savedFilters.nameInvalid'), 400);
    patch.name = name;
  }
  if ('filters' in input) {
    if (!input.filters || typeof input.filters !== 'object' || Array.isArray(input.filters))
      throw new InboxPreferenceError(t('savedFilters.filtersInvalid'), 400);
    patch.filters = parseInboxFilters(input.filters);
  }
  if ('position' in input) {
    const position = input.position;
    if (typeof position !== 'number' || !Number.isInteger(position) || position < 0 || position > MAX_POSITION)
      throw new InboxPreferenceError(t('savedFilters.positionInvalid'), 400);
    patch.position = position;
  }
  if (Object.keys(patch).length === 0) throw new InboxPreferenceError(t('savedFilters.nothingToUpdate'), 400);
  return patch;
}

export async function createSavedFilter(
  ctx: ViewContext,
  input: { name: string; filters: InboxFilters } & Sharing
): Promise<SavedFilter> {
  const me = member(ctx);
  return withTenant(me, async (tx) => {
    // Serialise this member's creates so the cap holds under concurrent saves.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('saved_filters'), hashtext(${me.userId}))`;
    const where = { account_id: me.accountId, user_id: me.userId };
    const count = await tx.saved_filters.count({ where });
    if (count >= MAX_SAVED_FILTERS)
      throw new InboxPreferenceError(t('savedFilters.limitReached', { max: MAX_SAVED_FILTERS }), 409);
    if (input.shared) {
      assertShareable(me, input);
      await lockWorkspaceViews(tx, me);
      await assertRoomForShared(tx, me);
    }
    const last = await tx.saved_filters.aggregate({ where, _max: { position: true } });
    const row = await tx.saved_filters.create({
      data: {
        account_id: me.accountId,
        user_id: me.userId,
        name: input.name,
        filters: { ...input.filters },
        position: Math.min((last._max.position ?? -1) + 1, MAX_POSITION),
        ...(input.shared ? { shared: true } : {}),
        ...(input.folder ? { folder: input.folder } : {}),
      },
      select,
    });
    return toDto(row, me);
  });
}

export async function updateSavedFilter(
  ctx: ViewContext,
  id: string,
  patch: SavedFilterPatch
): Promise<SavedFilter> {
  const me = member(ctx);
  if (!isUuid(id)) throw new InboxPreferenceError(t('savedFilters.notFound'), 404);
  return withTenant(me, async (tx) => {
    const row = await changeable(tx, me, id);
    // An admin changes a shared view of someone else, but does not make it private or move it in its maker's own order.
    if (row.user_id !== me.userId && (patch.shared === false || patch.position !== undefined)) throw viewForbidden();
    if (patch.is_default !== undefined && !maySetDefault(me)) throw defaultForbidden();
    const shared = patch.shared ?? row.shared;
    // A view that is private again is no longer the team default.
    const isDefault = patch.is_default ?? (row.is_default && shared);
    if (isDefault && !shared) throw new InboxPreferenceError('Share the view before it becomes the team default.', 400, 'default_not_shared');
    if (shared) assertShareable(me, {
      name: patch.name ?? row.name,
      folder: patch.folder === undefined ? row.folder : patch.folder,
      filters: patch.filters ?? parseInboxFilters(row.filters),
    });
    if (shared && !row.shared) await assertRoomForShared(tx, me);
    if (isDefault && !row.is_default)
      await tx.saved_filters.updateMany({ where: { account_id: me.accountId, is_default: true }, data: { is_default: false } });
    const where = { id, account_id: me.accountId };
    const data = {
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.filters !== undefined ? { filters: { ...patch.filters } } : {}),
      ...(patch.position !== undefined ? { position: patch.position } : {}),
      ...(patch.folder !== undefined ? { folder: patch.folder } : {}),
      ...(shared !== row.shared ? { shared } : {}),
      ...(isDefault !== row.is_default ? { is_default: isDefault } : {}),
    };
    const { count } = await tx.saved_filters.updateMany({ where, data });
    if (count === 0) throw new InboxPreferenceError(t('savedFilters.notFound'), 404);
    return toDto(await tx.saved_filters.findFirstOrThrow({ where, select }), me);
  });
}

export async function deleteSavedFilter(ctx: ViewContext, id: string): Promise<void> {
  const me = member(ctx);
  if (!isUuid(id)) throw new InboxPreferenceError(t('savedFilters.notFound'), 404);
  await withTenant(me, async (tx) => {
    await changeable(tx, me, id);
    const { count } = await tx.saved_filters.deleteMany({ where: { id, account_id: me.accountId } });
    if (count === 0) throw new InboxPreferenceError(t('savedFilters.notFound'), 404);
  });
}

/** The member's favourite quick reply ids, most recently starred first. */
export async function listQuickReplyFavourites(ctx: TenantContext): Promise<string[]> {
  const me = member(ctx);
  const rows = await withTenant(me, (tx) => tx.quick_reply_favourites.findMany({
    where: { account_id: me.accountId, user_id: me.userId },
    orderBy: { created_at: 'desc' },
    select: { quick_reply_id: true },
  }));
  return rows.map((row) => row.quick_reply_id);
}

/** Validates `{ quick_reply_id, favourite }`. */
export function parseFavouriteBody(body: unknown): { quickReplyId: string; favourite: boolean } {
  const input = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  if (!isUuid(input.quick_reply_id) || typeof input.favourite !== 'boolean')
    throw new InboxPreferenceError(t('savedFilters.favouriteInvalid'), 400);
  return { quickReplyId: input.quick_reply_id.toLowerCase(), favourite: input.favourite };
}

/** Idempotently stars or unstars a workspace quick reply for this member. */
export async function setQuickReplyFavourite(
  ctx: TenantContext,
  quickReplyId: string,
  favourite: boolean
): Promise<void> {
  const me = member(ctx);
  await withTenant(me, async (tx) => {
    const where = { account_id: me.accountId, user_id: me.userId, quick_reply_id: quickReplyId };
    if (!favourite) {
      await tx.quick_reply_favourites.deleteMany({ where });
      return;
    }
    const exists = await tx.quick_replies.findFirst({
      where: { id: quickReplyId, account_id: me.accountId },
      select: { id: true },
    });
    if (!exists) throw new InboxPreferenceError(t('savedFilters.quickReplyNotFound'), 404);
    await tx.quick_reply_favourites.createMany({ data: [where], skipDuplicates: true });
  });
}
