// Which channels a workspace uses (Stage 1). The one place that decides a
// channel's effective state, read by GET/PUT /api/account/channels, the
// channel layouts, the nav and the legacy-URL redirects.
//
// A channel is `available` (WhatsApp always; Instagram when the platform flag
// is on and the plan includes it), `enabled` (an explicit workspace_channels
// row, else the default: WhatsApp on, Instagram on only while an Instagram
// account is connected) and has a `connection` (none, live or attention).
// The no-row default reproduces the app before Stage 1, so existing
// workspaces need no backfill and see no change.
//
// Every function takes a tenant transaction (withTenant); the queries also
// filter by account_id. Nothing here returns tokens or customer content.
import { Prisma } from '@prisma/client';
import { getEntitlements } from '@/lib/billing/entitlements';
import type { TenantTransaction } from '@/lib/db/tenant';
import { anyCrmAvailable } from '@/lib/integrations/crm/registry';
import { igCommentCatchupEnabled, instagramEnabled } from '@/lib/instagram/config';
import { instagramOrderFlowsEnabled } from '@/lib/flows/instagram-orders-flag';
import { productCardsEnabled } from '@/lib/flows/product-cards-flag';
import { automationDoctorEnabled } from '@/lib/automations/doctor/flag';
import { salesReportsEnabled } from '@/lib/analytics/sales-config';
import { tasksOnLeadsEnabled } from '@/lib/tasks/flag';
import { customerTicketsEnabled } from '@/lib/customer-tickets/flag';
import { composerToolsEnabled } from '@/lib/inbox/composer-tools';
import { findToolsEnabled } from '@/lib/inbox/find-tools';
import { teamToolsEnabled } from '@/lib/inbox/team-tools';
import { customerTypingEnabled, whatsappExtrasEnabled } from '@/lib/inbox/whatsapp-extras';
import { chatDeleteEnabled } from '@/lib/inbox/chat-delete';
import { chatToolsEnabled, forwardEnabled } from '@/lib/inbox/chat-tools-flag';
import { paymentEventTriggersEnabled } from '@/lib/events/payment-events-flag';
import { hideMessagesEnabled } from '@/lib/inbox/hidden-message';
import { messengerAutomationEnabled, messengerConfig, messengerHumanAgentEnabled } from '@/lib/messenger/config';
import { webchatEnabled, webchatFlowsEnabled } from '@/lib/webchat/config';
import type { Channel } from '@/types';
import { CHANNELS, isChannel } from './capabilities';

export type ChannelConnection = 'none' | 'live' | 'attention';
/** What the UI shows: off, enabled but not connected (setup), live, needs attention, or not available. */
export type ChannelState = 'off' | 'setup' | 'live' | 'attention' | 'unavailable';
export type ChannelUnavailableReason = 'platform_off' | 'plan';

export interface WorkspaceChannel {
  channel: Channel;
  available: boolean;
  /** Why the channel is not available; null when it is. */
  unavailableReason: ChannelUnavailableReason | null;
  /** Effective: turned on (row or default) and available. Gates the channel's section. */
  enabled: boolean;
  /** An admin or a connect path wrote a row for this channel. */
  explicit: boolean;
  connection: ChannelConnection;
  state: ChannelState;
}

export interface WorkspaceChannels {
  channels: Record<Channel, WorkspaceChannel>;
  /** Enabled channels, WhatsApp first. */
  enabled: Channel[];
  /** Any workspace_channels row exists (the onboarding picker shows only while false and nothing is connected). */
  chosen: boolean;
  /**
   * V1.2 website chat: present only while WEBCHAT_ENABLED is on (so the body is unchanged while it is off).
   * Not a Channel: it has no section, rows or connection of its own yet; the Settings tab reads it.
   */
  webchat?: {
    available: boolean;
    unavailableReason: 'plan' | null;
    /** v1.2-w3: the workspace has (or had) a widget, so web chats are listed in the All view. */
    inUse: boolean;
    /** left-e: present only while WEBCHAT_FLOWS_ENABLED is on; the Website chat settings then list its flows. */
    flows?: true;
  };
  /**
   * v2.3-f Facebook Messenger: present only while MESSENGER_ENABLED is on and the login is configured (the /api/messenger
   * routes answer then). Like website chat not a Channel. inUse: a Page is or was connected, so its chats are in the All view.
   * humanAgent: a person may answer up to 7 days after the customer's last message (else 24 hours); present only while that is on.
   * automation (v2.3-g): flows and the AI may answer there; present only while MESSENGER_AUTOMATION_ENABLED is on.
   */
  messenger?: { available: boolean; unavailableReason: 'plan' | null; inUse: boolean; humanAgent?: true; automation?: true };
  /** v1.3-h: present only while TASKS_ON_LEADS_ENABLED is on; Sales then has the Tasks tab. */
  tasks?: true;
  /** v2.2-d: present only while CUSTOMER_TICKETS_ENABLED is on; the contact panel then lists tickets and a message can open one. */
  tickets?: true;
  /** Backlog 319: present only while SALES_REPORTS_ENABLED is on; Analytics then has the Sales tab. */
  salesReports?: true;
  /** Backlog 321: only in the answer to a member who may see WhatsApp spend, while WHATSAPP_SPEND_REPORT_ENABLED is on; Analytics then has the Spend tab. */
  spendReport?: true;
  /** Backlog 348: present only while PAYMENT_EVENT_TRIGGERS_ENABLED is on; the trigger pickers and the webhook settings then offer the two payment events. */
  paymentEvents?: true;
  /** Backlog 339: present only while INSTAGRAM_ORDER_FLOWS_ENABLED (and INSTAGRAM_ENABLED) is on; Instagram flows then offer the order and payment triggers. */
  instagramOrders?: true;
  /** Backlog 304: present only while PRODUCT_CARDS_ENABLED is on; Instagram flows then offer "Send a product" and the product form asks for highlights and a button text. */
  productCards?: true;
  /** v1.5-k: present only while AI_AUTOMATION_DOCTOR_ENABLED is on; the Health button and "Why is this failing?" read it. */
  automationHealth?: true;
  /** v2.1-h: present only while a CRM is switched on here; the chat panel and the contact page then ask for CRM details. */
  crm?: true;
  /** v2.4-j: present only while HIDE_MESSAGE_ENABLED is on; the thread then offers hide and unhide. */
  hideMessages?: true;
  /** A02: present only while INBOX_COMPOSER_TOOLS_ENABLED is on; the composer then offers its new tools (link preview). */
  composerTools?: true;
  /** A02: present only while INBOX_WHATSAPP_EXTRAS_ENABLED is on; WhatsApp chats then offer contact cards and stickers, and recordings go as voice messages. */
  whatsappExtras?: true;
  /** A02: present only while INBOX_CUSTOMER_TYPING_ENABLED is on; the composer then tells the server that a reply is being written. */
  customerTyping?: true;
  /** A01 225: present only while INBOX_CHAT_DELETE_ENABLED is on; the chat menu then offers Clear messages and Delete chat to admins. */
  chatDelete?: true;
  /** A01: present only while INBOX_CHAT_TOOLS_ENABLED is on; the inbox then offers stars, mute and mark unread for me. */
  chatTools?: true;
  /** A01: present only while INBOX_FORWARD_ENABLED is on; the inbox then offers forwarding. */
  forwardMessages?: true;
  /** A03: present only while INBOX_FIND_TOOLS_ENABLED is on; shared views, "Arrange inbox" and archived alerts then work. */
  findTools?: true;
  /** A03 (235): present only while INBOX_TEAM_TOOLS_ENABLED is on; /api/account/preferences/customer-name then answers. */
  teamTools?: true;
  /** v2.4-a: present only while IG_COMMENT_CATCHUP_ENABLED (and INSTAGRAM_ENABLED) is on; the automation menu then offers "Run on recent comments". */
  commentCatchup?: true;
}

/** The raw inputs the effective state is computed from. */
export interface ChannelFacts {
  /** workspace_channels rows: channel -> enabled. */
  rows: Partial<Record<Channel, boolean>>;
  connections: Record<Channel, ChannelConnection>;
  /** INSTAGRAM_ENABLED is on. */
  instagramPlatform: boolean;
  /** The plan includes the 'instagram' feature. */
  instagramPlan: boolean;
  /** The plan includes the 'web_chat' feature (V1.2 website chat). */
  webchatPlan?: boolean;
  /** The plan includes the 'messenger' feature (v2.3-f). */
  messengerPlan?: boolean;
}

function unavailableReason(channel: Channel, facts: ChannelFacts): ChannelUnavailableReason | null {
  if (channel === 'whatsapp') return null;
  if (!facts.instagramPlatform) return 'platform_off';
  if (!facts.instagramPlan) return 'plan';
  return null;
}

/** Configured on/off before availability: the row, else the default. */
function configured(channel: Channel, facts: ChannelFacts): boolean {
  const row = facts.rows[channel];
  if (row !== undefined) return row;
  return channel === 'whatsapp' ? true : facts.connections.instagram !== 'none';
}

/**
 * Pure: the effective per-channel state from its facts. Connected implies
 * enabled here too, not only in the connect paths: a channel with a number or
 * account still attached stays visible even if its row says off (a connect path
 * that missed ensureChannelEnabled, or a row written before the connection), so
 * a live channel's inbox never disappears while its messages keep arriving.
 */
export function effectiveChannels(facts: ChannelFacts): WorkspaceChannels {
  const channels = Object.fromEntries(CHANNELS.map((channel) => {
    const reason = unavailableReason(channel, facts);
    const available = reason === null;
    const connection = facts.connections[channel];
    const enabled = available && (configured(channel, facts) || connection !== 'none');
    const state: ChannelState = !available ? 'unavailable'
      : !enabled ? 'off'
      : connection === 'none' ? 'setup'
      : connection;
    return [channel, {
      channel, available, unavailableReason: reason, enabled,
      explicit: facts.rows[channel] !== undefined, connection, state,
    } satisfies WorkspaceChannel];
  })) as Record<Channel, WorkspaceChannel>;
  return {
    channels,
    enabled: CHANNELS.filter((c) => channels[c].enabled),
    chosen: CHANNELS.some((c) => facts.rows[c] !== undefined),
  };
}

/** Reads the facts for one workspace inside its tenant transaction. */
export async function readChannelFacts(tx: TenantTransaction, accountId: string,
  env: Record<string, string | undefined> = process.env): Promise<ChannelFacts> {
  const rows = await tx.$queryRaw<{ channel: string; enabled: boolean }[]>(Prisma.sql`
    SELECT channel, enabled FROM workspace_channels WHERE account_id=${accountId}::uuid`);
  // A number counts once it is not admin-removed (status 'disconnected' with its token cleared).
  // It needs attention when it is not connected (registration failed) or Meta rejected its token.
  const [wa] = await tx.$queryRaw<{ usable: number; attention: number }[]>(Prisma.sql`
    SELECT count(*)::int AS usable,
      count(*) FILTER (WHERE status <> 'connected' OR health_error = 'token')::int AS attention
    FROM whatsapp_config
    WHERE account_id=${accountId}::uuid AND NOT (status = 'disconnected' AND access_token = '')`);
  const [ig] = await tx.$queryRaw<{ live: number; attention: number }[]>(Prisma.sql`
    SELECT count(*) FILTER (WHERE status = 'active')::int AS live,
      count(*) FILTER (WHERE status IN ('token_invalid','permission_missing'))::int AS attention
    FROM instagram_accounts
    WHERE account_id=${accountId}::uuid AND status <> 'disconnected'`);
  const instagramPlatform = instagramEnabled(env);
  const entitlements = await getEntitlements(tx, accountId);
  const instagramPlan = entitlements.features.instagram === true;
  const webchatPlan = entitlements.features.web_chat === true;
  const explicit: Partial<Record<Channel, boolean>> = {};
  for (const row of rows) if (isChannel(row.channel)) explicit[row.channel] = row.enabled;
  return {
    rows: explicit,
    connections: {
      whatsapp: (wa?.attention ?? 0) > 0 ? 'attention' : (wa?.usable ?? 0) > 0 ? 'live' : 'none',
      instagram: (ig?.attention ?? 0) > 0 ? 'attention' : (ig?.live ?? 0) > 0 ? 'live' : 'none',
    },
    instagramPlatform,
    instagramPlan,
    webchatPlan,
    messengerPlan: entitlements.features.messenger === true,
  };
}

/** The workspace's effective channel state. Any member may read it. */
export async function getWorkspaceChannels(tx: TenantTransaction, accountId: string,
  env: Record<string, string | undefined> = process.env): Promise<WorkspaceChannels> {
  const facts = await readChannelFacts(tx, accountId, env);
  const state: WorkspaceChannels = { ...effectiveChannels(facts), ...(tasksOnLeadsEnabled(env) ? { tasks: true } : {}),
    ...(customerTicketsEnabled(env) ? { tickets: true } : {}), ...(salesReportsEnabled(env) ? { salesReports: true } : {}), ...(paymentEventTriggersEnabled(env) ? { paymentEvents: true } : {}),
    ...(automationDoctorEnabled(env) ? { automationHealth: true } : {}), ...(anyCrmAvailable(env) ? { crm: true } : {}),
    ...(hideMessagesEnabled(env) ? { hideMessages: true } : {}), ...(chatDeleteEnabled(env) ? { chatDelete: true } : {}), ...(composerToolsEnabled(env) ? { composerTools: true } : {}),
    ...(whatsappExtrasEnabled(env) ? { whatsappExtras: true } : {}), ...(customerTypingEnabled(env) ? { customerTyping: true } : {}), ...(igCommentCatchupEnabled(env) ? { commentCatchup: true } : {}),
    ...(chatToolsEnabled(env) ? { chatTools: true } : {}), ...(forwardEnabled(env) ? { forwardMessages: true } : {}),
    ...(instagramOrderFlowsEnabled(env) ? { instagramOrders: true } : {}), ...(productCardsEnabled(env) ? { productCards: true } : {}),
    ...(findToolsEnabled(env) ? { findTools: true } : {}), ...(teamToolsEnabled(env) ? { teamTools: true } : {}) };
  if (messengerConfig(env)) {
    const [pages] = await tx.$queryRaw<{ in_use: boolean }[]>(Prisma.sql`SELECT EXISTS(
      SELECT 1 FROM messenger_pages WHERE account_id=${accountId}::uuid) AS in_use`);
    state.messenger = { available: facts.messengerPlan === true, unavailableReason: facts.messengerPlan ? null : 'plan', inUse: pages?.in_use === true,
      ...(messengerHumanAgentEnabled(env) ? { humanAgent: true as const } : {}),
      ...(messengerAutomationEnabled(env) ? { automation: true as const } : {}) };
  }
  if (!webchatEnabled(env)) return state;
  const available = facts.webchatPlan === true;
  // v1.2-w3: any widget ever made (deleted ones too, their chats stay) puts web chats in the All view.
  const [widgets] = await tx.$queryRaw<{ in_use: boolean }[]>(Prisma.sql`SELECT EXISTS(
    SELECT 1 FROM web_widgets WHERE account_id=${accountId}::uuid) AS in_use`);
  return { ...state, webchat: { available, unavailableReason: available ? null : 'plan', inUse: widgets?.in_use === true,
    ...(webchatFlowsEnabled(env) ? { flows: true as const } : {}) } };
}

export type ChannelSettingsErrorCode = 'invalid_request' | 'channel_connected' | 'last_channel' | 'plan_required' | 'platform_off';

const ERROR_STATUS: Record<ChannelSettingsErrorCode, number> = {
  invalid_request: 400,
  channel_connected: 409,
  last_channel: 409,
  plan_required: 402,
  platform_off: 503,
};

export class ChannelSettingsError extends Error {
  readonly status: number;
  constructor(readonly code: ChannelSettingsErrorCode, readonly channel?: Channel) {
    super(code);
    this.name = 'ChannelSettingsError';
    this.status = ERROR_STATUS[code];
  }
}

export type ChannelChanges = Partial<Record<Channel, boolean>>;

/** A PUT body: `{ channels: { whatsapp?: boolean, instagram?: boolean } }` with at least one channel. */
export function parseChannelChanges(body: unknown): ChannelChanges {
  const fail = () => new ChannelSettingsError('invalid_request');
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw fail();
  const outer = body as Record<string, unknown>;
  if (Object.keys(outer).some((key) => key !== 'channels')) throw fail();
  const input = outer.channels;
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw fail();
  const changes: ChannelChanges = {};
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (!isChannel(key) || typeof value !== 'boolean') throw fail();
    changes[key] = value;
  }
  if (!Object.keys(changes).length) throw fail();
  return changes;
}

/**
 * Checks the channel rules for a change against the current facts. Throws the
 * first broken rule: turning Instagram on needs it available (402 plan / 503
 * platform); a connected channel cannot be turned off (409, disconnect first,
 * so inbound is never dropped); at least one channel stays enabled (409).
 */
export function assertChannelChange(facts: ChannelFacts, changes: ChannelChanges): ChannelFacts {
  const before = effectiveChannels(facts);
  for (const channel of CHANNELS) {
    const next = changes[channel];
    if (next === true && !before.channels[channel].available)
      throw new ChannelSettingsError(before.channels[channel].unavailableReason === 'plan' ? 'plan_required' : 'platform_off', channel);
    if (next === false && before.channels[channel].connection !== 'none')
      throw new ChannelSettingsError('channel_connected', channel);
  }
  const after: ChannelFacts = { ...facts, rows: { ...facts.rows, ...changes } };
  if (!effectiveChannels(after).enabled.length) throw new ChannelSettingsError('last_channel');
  return after;
}

const upsertRow = (tx: TenantTransaction, accountId: string, channel: Channel, enabled: boolean, userId: string | null) =>
  tx.$executeRaw(Prisma.sql`
    INSERT INTO workspace_channels(account_id, channel, enabled, enabled_at, updated_by_user_id)
    VALUES(${accountId}::uuid, ${channel}, ${enabled}, CASE WHEN ${enabled}::boolean THEN now() END, ${userId}::uuid)
    ON CONFLICT (account_id, channel) DO UPDATE SET enabled = EXCLUDED.enabled,
      enabled_at = CASE WHEN NOT EXCLUDED.enabled THEN NULL
        WHEN workspace_channels.enabled THEN workspace_channels.enabled_at ELSE now() END,
      updated_by_user_id = EXCLUDED.updated_by_user_id`);

/** One writer per workspace at a time, so two saves cannot both pass the one-channel rule. */
const lockChannels = (tx: TenantTransaction, accountId: string) =>
  tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`${accountId}:workspace_channels`}))`);

/**
 * An admin's change (PUT /api/account/channels): checks the rules under a
 * per-workspace lock, writes a row per channel named in `changes`, records an
 * audit row (channel names and on/off only) and returns the new state.
 */
export async function setWorkspaceChannels(tx: TenantTransaction, ctx: { accountId: string; userId: string },
  changes: ChannelChanges): Promise<WorkspaceChannels> {
  await lockChannels(tx, ctx.accountId);
  const facts = await readChannelFacts(tx, ctx.accountId);
  assertChannelChange(facts, changes);
  const changed: ChannelChanges = {};
  for (const channel of CHANNELS) {
    const next = changes[channel];
    if (next === undefined) continue;
    await upsertRow(tx, ctx.accountId, channel, next, ctx.userId);
    if (facts.rows[channel] !== next) changed[channel] = next;
  }
  if (Object.keys(changed).length)
    await tx.$executeRaw(Prisma.sql`INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
      VALUES(${ctx.accountId}::uuid, ${ctx.userId}::uuid, 'channels.updated', ${ctx.accountId}, ${JSON.stringify(changed)}::jsonb)`);
  return getWorkspaceChannels(tx, ctx.accountId);
}

/**
 * Connected implies enabled: a connect path calls this in the same
 * transaction that stores the new number or Instagram account. A worker
 * transaction passes no user. Leaves an already-enabled row untouched.
 */
export async function ensureChannelEnabled(tx: TenantTransaction, accountId: string, channel: Channel,
  userId: string | null = null): Promise<void> {
  await lockChannels(tx, accountId);
  await tx.$executeRaw(Prisma.sql`
    INSERT INTO workspace_channels(account_id, channel, enabled, enabled_at, updated_by_user_id)
    VALUES(${accountId}::uuid, ${channel}, true, now(), ${userId}::uuid)
    ON CONFLICT (account_id, channel) DO UPDATE SET enabled = true, enabled_at = now(),
      updated_by_user_id = EXCLUDED.updated_by_user_id
    WHERE NOT workspace_channels.enabled`);
}
