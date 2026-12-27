// Per-channel team access (server only). An admin limits an agent or viewer to
// some of the workspace's WhatsApp numbers and Instagram accounts; reads and
// actions on every other channel's conversations are refused.
//
// Enforcement lives in SQL: conversationVisibleSql (inbox-scope.ts) carries the
// rule into every conversation read and write that already applied agent
// visibility, and the member_channel_allows trigger refuses an assignment to a
// member without access. This module is the TypeScript side: the caller's
// allowed set (resolved from the live session's member and role inside the
// tenant transaction), the filter for members who may receive a conversation
// (routing, notifications), and the admin read/write of a member's list.
//
// Storage (20261220000000_member_channel_access): a member_channel_scopes row
// marks a member as limited; member_channel_grants rows list their channels.
// No scope row = every channel. A grant cascades away with its number or
// account, so a member whose channels were all removed has none, never all.
// Website chat (v1.2-w3, 20270207300000_member_channel_webchat): the scope row's
// `webchat` column lets a limited member see every web chat (default false).
// The admin list reads and writes it only while WEBCHAT_ENABLED is on.
// Messenger (v2.3-f, 20270415100500_member_channel_messenger): a grant can name a Facebook Page. A limited
// member sees no Messenger chat until a Page is ticked for them. The admin list shows and changes Page grants
// only while MESSENGER_ENABLED is on; off, the stored ones stay as they are.
import { Prisma } from '@prisma/client';
import { hasAdminCustomRole } from '@/lib/auth/custom-roles';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { requireFeature } from '@/lib/billing/entitlements';
import { messengerEnabled } from '@/lib/messenger/config';
import { webchatEnabled } from '@/lib/webchat/config';
import { visibilityRestricted } from './inbox-scope';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Most channels one member list holds (far above any workspace's channel count). */
export const MAX_MEMBER_CHANNELS = 200;

export type ChannelAccess =
  | { restricted: false }
  | { restricted: true; whatsapp: ReadonlySet<string>; instagram: ReadonlySet<string>; messenger: ReadonlySet<string>; webchat: boolean };

export const ALL_CHANNELS: ChannelAccess = { restricted: false };

export interface ChannelGrantRow {
  whatsapp_config_id: string | null;
  instagram_account_id: string | null;
  messenger_page_id?: string | null;
}

/**
 * The allowed set for a member: every channel for owners, admins, the worker
 * (no role) and anyone without a scope row; otherwise exactly the granted
 * numbers, accounts and Pages (none at all when every grant is gone).
 */
export function resolveChannelAccess(role: string | null | undefined, scoped: boolean, grants: readonly ChannelGrantRow[],
  webchat = false): ChannelAccess {
  if (!visibilityRestricted(role) || !scoped) return ALL_CHANNELS;
  const whatsapp = new Set<string>();
  const instagram = new Set<string>();
  const messenger = new Set<string>();
  for (const grant of grants) {
    if (grant.whatsapp_config_id) whatsapp.add(grant.whatsapp_config_id.toLowerCase());
    if (grant.instagram_account_id) instagram.add(grant.instagram_account_id.toLowerCase());
    if (grant.messenger_page_id) messenger.add(grant.messenger_page_id.toLowerCase());
  }
  return { restricted: true, whatsapp, instagram, messenger, webchat };
}

/** The conversation's channel ids, as the conversations row carries them. The Page must be named, so no query forgets it. */
export interface ConversationChannelRef {
  channel?: string | null;
  whatsapp_config_id?: string | null;
  instagram_account_id?: string | null;
  messenger_page_id: string | null | undefined;
}

/** Pure twin of memberChannelAllowsSql: may a member with `access` work on this conversation? */
export function allowsConversation(access: ChannelAccess, conversation: Partial<ConversationChannelRef>): boolean {
  if (!access.restricted) return true;
  if (conversation.channel === 'webchat') return access.webchat;
  if (conversation.channel === 'instagram')
    return !!conversation.instagram_account_id && access.instagram.has(conversation.instagram_account_id.toLowerCase());
  if (conversation.channel === 'messenger')
    return !!conversation.messenger_page_id && access.messenger.has(conversation.messenger_page_id.toLowerCase());
  return !!conversation.whatsapp_config_id && access.whatsapp.has(conversation.whatsapp_config_id.toLowerCase());
}

/** May a member with `access` send from this WhatsApp number? */
export function allowsNumber(access: ChannelAccess, numberId: string): boolean {
  return !access.restricted || access.whatsapp.has(numberId.toLowerCase());
}

async function readScope(tx: TenantTransaction, accountId: string, userId: string): Promise<{ scoped: boolean; grants: ChannelGrantRow[]; webchat: boolean }> {
  const scope = await tx.$queryRaw<{ n: number; webchat: boolean | null }[]>`SELECT count(*)::int AS n,
      bool_or(webchat) AS webchat FROM member_channel_scopes
    WHERE account_id=${accountId}::uuid AND user_id=${userId}::uuid`;
  if (!scope[0]?.n) return { scoped: false, grants: [], webchat: false };
  const grants = await tx.$queryRaw<ChannelGrantRow[]>`SELECT whatsapp_config_id::text AS whatsapp_config_id,
      instagram_account_id::text AS instagram_account_id, messenger_page_id::text AS messenger_page_id
    FROM member_channel_grants WHERE account_id=${accountId}::uuid AND user_id=${userId}::uuid`;
  return { scoped: true, grants, webchat: scope[0].webchat === true };
}

/** The caller's allowed set, inside their tenant transaction (role and member from the live session). */
export async function loadChannelAccess(tx: TenantTransaction, ctx: TenantContext): Promise<ChannelAccess> {
  if (!visibilityRestricted(ctx.role) || !ctx.userId) return ALL_CHANNELS;
  const { scoped, grants, webchat } = await readScope(tx, ctx.accountId, ctx.userId);
  return resolveChannelAccess(ctx.role, scoped, grants, webchat);
}

/** loadChannelAccess in its own tenant transaction. */
export async function channelAccessFor(ctx: TenantContext): Promise<ChannelAccess> {
  if (!visibilityRestricted(ctx.role)) return ALL_CHANNELS;
  return withTenant(ctx, (tx) => loadChannelAccess(tx, ctx));
}

/**
 * Of `members`, those who may work on the conversation (their role from the
 * current membership). Routing, the inbox assignment and notifications use it.
 */
export async function membersWithChannelAccess(
  tx: TenantTransaction,
  accountId: string,
  members: Iterable<string>,
  conversation: ConversationChannelRef,
): Promise<Set<string>> {
  const ids = [...new Set([...members].map((id) => id.toLowerCase()))].filter((id) => UUID.test(id));
  if (!ids.length) return new Set();
  const rows = await tx.$queryRaw<{ user_id: string }[]>`SELECT m.user_id::text AS user_id FROM account_memberships m
    WHERE m.account_id=${accountId}::uuid AND m.user_id = ANY(${ids}::uuid[])
      AND member_channel_allows(m.account_id, m.user_id, m.role, ${conversation.channel ?? 'whatsapp'},
        ${conversation.whatsapp_config_id ?? null}::uuid, ${conversation.instagram_account_id ?? null}::uuid,
        ${conversation.messenger_page_id ?? null}::uuid)`;
  return new Set(rows.map((row) => row.user_id.toLowerCase()));
}

// ---------------------------------------------------------------- admin: a member's list

export class ChannelAccessError extends Error {
  constructor(readonly code: 'not_found' | 'invalid_request' | 'not_restrictable' | 'forbidden' | 'owner_only', readonly status: number) {
    super(code);
    this.name = 'ChannelAccessError';
  }
}

export type ChannelAccessInput = { mode: 'all' } | { mode: 'selected'; whatsapp: string[]; instagram: string[]; messenger?: string[]; webchat?: boolean };

/** A member's list as admins see it: null for every channel. */
export interface MemberChannels {
  whatsapp: string[];
  instagram: string[];
  /** Facebook Pages (messenger_pages.id, v2.3-f): present only while MESSENGER_ENABLED is on. */
  messenger?: string[];
  /** Website chat (v1.2-w3): present only while WEBCHAT_ENABLED is on. */
  webchat?: boolean;
}

function idList(value: unknown): string[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_MEMBER_CHANNELS || !value.every((id) => typeof id === 'string' && UUID.test(id))) return null;
  return [...new Set(value.map((id: string) => id.toLowerCase()))];
}

/** `{ mode: 'all' }` or `{ mode: 'selected', whatsapp: uuid[], instagram: uuid[], messenger?: uuid[], webchat?: boolean }`. */
export function parseChannelAccessInput(body: unknown): ChannelAccessInput {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ChannelAccessError('invalid_request', 400);
  const input = body as Record<string, unknown>;
  if (input.mode === 'all') return { mode: 'all' };
  if (input.mode !== 'selected') throw new ChannelAccessError('invalid_request', 400);
  const whatsapp = idList(input.whatsapp);
  const instagram = idList(input.instagram);
  // Messenger (v2.3-f): while the switch is off the key is ignored like any unknown one.
  const named = messengerEnabled() ? input.messenger : undefined;
  const messenger = idList(named);
  if (!whatsapp || !instagram || !messenger) throw new ChannelAccessError('invalid_request', 400);
  // Website chat (v1.2-w3): only a boolean counts; anything else is ignored (as every unknown key was before).
  return { mode: 'selected', whatsapp, instagram, ...(named === undefined ? {} : { messenger }),
    ...(typeof input.webchat === 'boolean' ? { webchat: input.webchat } : {}) };
}

/** Every limited member's list in this workspace (admins; the members roster). */
export async function listMemberChannels(tx: TenantTransaction, accountId: string,
  env: Record<string, string | undefined> = process.env): Promise<Map<string, MemberChannels>> {
  const withWebchat = webchatEnabled(env);
  const withMessenger = messengerEnabled(env);
  const rows = await tx.$queryRaw<{ user_id: string; whatsapp: string[]; instagram: string[]; messenger: string[]; webchat: boolean }[]>`
    SELECT s.user_id::text AS user_id, bool_or(s.webchat) AS webchat,
      COALESCE(array_agg(g.whatsapp_config_id::text ORDER BY g.whatsapp_config_id) FILTER (WHERE g.whatsapp_config_id IS NOT NULL), '{}') AS whatsapp,
      COALESCE(array_agg(g.instagram_account_id::text ORDER BY g.instagram_account_id) FILTER (WHERE g.instagram_account_id IS NOT NULL), '{}') AS instagram,
      COALESCE(array_agg(g.messenger_page_id::text ORDER BY g.messenger_page_id) FILTER (WHERE g.messenger_page_id IS NOT NULL), '{}') AS messenger
    FROM member_channel_scopes s
    LEFT JOIN member_channel_grants g ON g.account_id=s.account_id AND g.user_id=s.user_id
    WHERE s.account_id=${accountId}::uuid
    GROUP BY s.user_id`;
  return new Map(rows.map((row) => [row.user_id.toLowerCase(), { whatsapp: row.whatsapp, instagram: row.instagram,
    ...(withMessenger ? { messenger: row.messenger } : {}), ...(withWebchat ? { webchat: row.webchat === true } : {}) }]));
}

/**
 * Sets a member's list (owners and admins, as themselves: RLS allows admin
 * writes only). Owners and admins cannot be limited; another workspace's member
 * is not found; ids that are not this workspace's numbers, accounts or Pages are
 * dropped. Audit-logged. Returns the stored list (null = every channel).
 */
export async function setMemberChannels(
  tenant: TenantContext & { userId: string },
  memberId: string,
  input: ChannelAccessInput,
  env: Record<string, string | undefined> = process.env,
): Promise<MemberChannels | null> {
  const withWebchat = webchatEnabled(env);
  const withMessenger = messengerEnabled(env);
  // Admins only, also here: RLS would silently drop an agent's change but the audit row would still be written.
  if (tenant.role !== 'owner' && tenant.role !== 'admin') throw new ChannelAccessError('forbidden', 403);
  if (!UUID.test(memberId)) throw new ChannelAccessError('not_found', 404);
  return withTenant(tenant, async (tx) => {
    const [member] = await tx.$queryRaw<{ role: string }[]>`SELECT role FROM account_memberships
      WHERE account_id=${tenant.accountId}::uuid AND user_id=${memberId}::uuid`;
    if (!member) throw new ChannelAccessError('not_found', 404);
    if (tenant.role !== 'owner' && (await hasAdminCustomRole(tx, tenant.accountId, memberId))) throw new ChannelAccessError('owner_only', 403);
    let stored: MemberChannels | null = null;
    if (input.mode === 'all') {
      await tx.$executeRaw`DELETE FROM member_channel_scopes WHERE account_id=${tenant.accountId}::uuid AND user_id=${memberId}::uuid`;
    } else {
      if (!visibilityRestricted(member.role)) throw new ChannelAccessError('not_restrictable', 400);
      // Setting or changing a limit needs the feature; going back to every channel (above) never does,
      // and limits already stored stay enforced whatever the plan.
      await requireFeature(tx, tenant.accountId, 'member_channel_access');
      const whatsapp = (await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM whatsapp_config
        WHERE account_id=${tenant.accountId}::uuid AND id = ANY(${input.whatsapp}::uuid[]) ORDER BY id`).map((row) => row.id);
      const instagram = (await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM instagram_accounts
        WHERE account_id=${tenant.accountId}::uuid AND id = ANY(${input.instagram}::uuid[]) ORDER BY id`).map((row) => row.id);
      // Off: the webchat column is neither written nor returned (a stored value is left alone). On, a body
      // without the key (an older tab, a caller that only edits numbers) also leaves it alone.
      let webchat = input.webchat === true;
      if (withWebchat && input.webchat !== undefined)
        await tx.$executeRaw`INSERT INTO member_channel_scopes(account_id,user_id,updated_by,webchat) VALUES
            (${tenant.accountId}::uuid,${memberId}::uuid,${tenant.userId}::uuid,${webchat})
          ON CONFLICT (account_id,user_id) DO UPDATE SET updated_by=EXCLUDED.updated_by, updated_at=now(), webchat=EXCLUDED.webchat`;
      else
        await tx.$executeRaw`INSERT INTO member_channel_scopes(account_id,user_id,updated_by) VALUES
            (${tenant.accountId}::uuid,${memberId}::uuid,${tenant.userId}::uuid)
          ON CONFLICT (account_id,user_id) DO UPDATE SET updated_by=EXCLUDED.updated_by, updated_at=now()`;
      if (withWebchat && input.webchat === undefined) {
        const [scope] = await tx.$queryRaw<{ webchat: boolean }[]>`SELECT webchat FROM member_channel_scopes
          WHERE account_id=${tenant.accountId}::uuid AND user_id=${memberId}::uuid`;
        webchat = scope?.webchat === true;
      }
      // Page grants follow the webchat rule above: off, or on with a body without the key, the stored ones stay.
      const setPages = withMessenger && input.messenger !== undefined;
      const messenger = !withMessenger ? [] : (setPages
        ? await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM messenger_pages
            WHERE account_id=${tenant.accountId}::uuid AND id = ANY(${input.messenger}::uuid[]) ORDER BY id`
        : await tx.$queryRaw<{ id: string }[]>`SELECT messenger_page_id::text AS id FROM member_channel_grants
            WHERE account_id=${tenant.accountId}::uuid AND user_id=${memberId}::uuid AND messenger_page_id IS NOT NULL
            ORDER BY messenger_page_id`).map((row) => row.id);
      await tx.$executeRaw`DELETE FROM member_channel_grants WHERE account_id=${tenant.accountId}::uuid AND user_id=${memberId}::uuid
        AND (${setPages} OR messenger_page_id IS NULL)`;
      if (whatsapp.length)
        await tx.$executeRaw`INSERT INTO member_channel_grants(account_id,user_id,whatsapp_config_id)
          SELECT ${tenant.accountId}::uuid, ${memberId}::uuid, id FROM unnest(${whatsapp}::uuid[]) AS id`;
      if (instagram.length)
        await tx.$executeRaw`INSERT INTO member_channel_grants(account_id,user_id,instagram_account_id)
          SELECT ${tenant.accountId}::uuid, ${memberId}::uuid, id FROM unnest(${instagram}::uuid[]) AS id`;
      if (setPages && messenger.length)
        await tx.$executeRaw`INSERT INTO member_channel_grants(account_id,user_id,messenger_page_id)
          SELECT ${tenant.accountId}::uuid, ${memberId}::uuid, id FROM unnest(${messenger}::uuid[]) AS id`;
      stored = { whatsapp, instagram, ...(withMessenger ? { messenger } : {}), ...(withWebchat ? { webchat } : {}) };
    }
    await tx.$executeRaw(Prisma.sql`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
      VALUES(${tenant.accountId}::uuid,${tenant.userId}::uuid,'members.channels_updated',${memberId},
        ${JSON.stringify(stored ? { mode: 'selected', ...stored } : { mode: 'all' })}::jsonb)`);
    return stored;
  });
}
