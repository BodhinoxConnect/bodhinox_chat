import { CURRENT_ZONE_NAMES } from '@/lib/appointments/time-zone-names';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { hasActiveReason } from '@/lib/inbox/close-reasons';
import { AUTO_RESOLVE_MINUTES, CLOSE_REASON_MODES, type CloseReasonMode } from '@/lib/inbox/close-reasons-contract';
import { QUIET_MESSAGE_KINDS, type QuietMessageKind } from '@/lib/inbox/inbox-rules-contract';
import { closeToolsEnabled, inboxRulesEnabled, waitReplyEnabled } from '@/lib/inbox/resolve-flags';
import { DEFAULT_WAIT_REPLY, WAIT_REPLY_KEYS, WAIT_REPLY_MINUTES, type WaitReplySettings } from '@/lib/inbox/wait-reply-contract';
import { parseHoldingMessage } from '@/lib/ai/holding-message-rules';
import { teamToolsEnabled } from '@/lib/inbox/team-tools';
import { validInstagramText } from '@/lib/instagram/graph-limits';
import {
  AGENT_REPLY_PAUSE_LIMITS, AGENT_VISIBILITY_MODES, AUTO_ASSIGN_METHODS, AUTO_ASSIGN_MODES, DEFAULT_INBOX_BEHAVIOUR, HANDOFF_REMINDER_LIMITS,
  type AgentVisibility, type AutoAssignMethod, type AutoAssignMode, type InboxBehaviourSettings,
} from '@/types';
import {
  AWAY_REPLY_MODES,
  DEFAULT_INBOX_SETTINGS,
  isValidTimeZone,
  parseWorkingHours,
  type AwayReplyMode,
  type InboxSettings,
} from './working-hours';

/**
 * Workspace inbox settings (workspace_inbox_settings): time zone, working
 * hours, away message (with a WhatsApp and an Instagram switch), auto-resolve
 * and first-response SLA, and (Stage 5) how long an agent reply pauses
 * automations, the assignment mode and agent visibility, and (v1.1-d) the
 * minutes before one reminder about an AI handoff nobody took (0 = off), (v1.3-q)
 * whether WhatsApp customers see blue ticks when their chat is read, (left-c) whether a
 * WhatsApp message the customer deleted is kept with a label, and (ie-c) whether
 * automatic assignment takes turns or picks the member with the fewest open chats, (v3.0-a) whether a member's
 * resolve gives the chat back to the bot and writes an AI summary note, (v3.0-c)
 * whether the away text goes to the customer or into a private note, and (v3.0-d) whether the
 * assignee becomes the owner of a contact without one, and (A04, while
 * INBOX_CLOSE_TOOLS_ENABLED is on) the auto-resolve time in minutes and whether
 * a member is asked for a closing reason, and (A04, while INBOX_RULES_ENABLED is
 * on) which Instagram messages without words open no chat, and (A03, while
 * INBOX_TEAM_TOOLS_ENABLED is on) whether new chats go to the contact's owner
 * first and whether customers see the member's name on WhatsApp text replies, and (A04, while
 * INBOX_WAIT_REPLY_ENABLED is on) the holding reply to a customer who waits. Every member reads
 * them; admins write them as themselves (RLS admin write). A workspace without
 * a row uses DEFAULT_INBOX_SETTINGS.
 */

export const MAX_AWAY_MESSAGE = 1024;
export const MAX_AUTO_RESOLVE_HOURS = 720;
export const MAX_SLA_MINUTES = 10080;

export type InboxSettingsErrorCode =
  | 'invalid_timezone' | 'invalid_working_hours' | 'invalid_away_message' | 'invalid_auto_resolve' | 'invalid_sla'
  | 'invalid_pause' | 'invalid_assignment' | 'invalid_visibility' | 'invalid_handoff_reminder'
  | 'invalid_read_receipts' | 'invalid_keep_deleted' | 'invalid_assignment_method'
  | 'invalid_resolve_handback' | 'invalid_resolve_summary' | 'invalid_away_mode' | 'invalid_contact_owner_auto'
  | 'invalid_auto_resolve_minutes' | 'invalid_close_reason_mode' | 'close_reason_needed' | 'invalid_quiet_messages'
  | 'invalid_route_to_contact_owner' | 'invalid_show_agent_name'
  | 'invalid_wait_reply' | 'invalid_wait_reply_text' | 'invalid_wait_reply_minutes' | 'wait_reply_incomplete';

export class InboxSettingsError extends Error {
  constructor(readonly code: InboxSettingsErrorCode) {
    super(code);
    this.name = 'InboxSettingsError';
  }
}

/**
 * The stored settings: the shared shape plus the per-channel away switch.
 * away_message_enabled stays the WhatsApp switch; instagram_away_message_enabled
 * (Stage 2, default off) sends the same away text on Instagram.
 */
export interface WorkspaceInboxSettings extends InboxSettings, InboxBehaviourSettings, Partial<WaitReplySettings> {
  instagram_away_message_enabled: boolean;
  /** v3.0-c: saved by the working-hours card; acts only while WORKING_HOURS_V2_ENABLED is on. */
  away_reply_mode: AwayReplyMode;
  /** A04, both only while INBOX_CLOSE_TOOLS_ENABLED is on: null = auto_resolve_after_hours counts. */
  auto_resolve_after_minutes?: number | null;
  close_reason_mode?: CloseReasonMode;
  /** A04, only while INBOX_RULES_ENABLED is on: the kinds of Instagram messages without words that open no chat. */
  instagram_quiet_messages?: QuietMessageKind[];
  /** A03, only while INBOX_TEAM_TOOLS_ENABLED is on: new chats go to the contact's owner before the rules (owner-route.ts). */
  route_to_contact_owner?: boolean;
  /** A03, the same switch: WhatsApp text replies written by a member start with their name (customer-name.ts). */
  show_agent_name?: boolean;
}

// Stage 5 settings and their defaults live in @/types (client-safe); 5D and 5E
// implement what each one does.
export { DEFAULT_INBOX_BEHAVIOUR, type InboxBehaviourSettings };

/**
 * A validated PUT body. The Instagram switch and the Stage 5 settings are
 * optional so older clients that do not send them leave them as they are.
 */
export type InboxSettingsInput = InboxSettings & Pick<WorkspaceInboxSettings, 'auto_resolve_after_minutes' | 'close_reason_mode' | 'instagram_quiet_messages' | 'route_to_contact_owner' | 'show_agent_name'>
  & { instagram_away_message_enabled?: boolean; away_reply_mode?: AwayReplyMode } & Partial<InboxBehaviourSettings> & Partial<WaitReplySettings>;

type SettingsRow = Omit<WorkspaceInboxSettings, 'working_hours' | 'auto_assign_mode' | 'agent_visibility' | 'auto_assign_method' | 'away_reply_mode'>
  & { working_hours: unknown; auto_assign_mode: string; agent_visibility: string; auto_assign_method: string; away_reply_mode: string };

/** The stored minutes while the hours still belong to them; an older release changes the hours alone, and then those count. */
const storedMinutes = (minutes: number | null | undefined, hours: number | null | undefined): number | null =>
  minutes && hours === Math.ceil(minutes / 60) ? minutes : null;

const waitReplyOf = (row: Partial<WaitReplySettings> | undefined): WaitReplySettings =>
  Object.fromEntries(WAIT_REPLY_KEYS.map((key) => [key, row?.[key] ?? DEFAULT_WAIT_REPLY[key]])) as unknown as WaitReplySettings;

/** The settings only a switched-on part has. The worker's sweep reads the minutes here too (lifecycle.ts). */
function switchedSettings(row: SettingsRow | undefined): Partial<WorkspaceInboxSettings> {
  return {
    ...(closeToolsEnabled() ? { auto_resolve_after_minutes: storedMinutes(row?.auto_resolve_after_minutes, row?.auto_resolve_after_hours), close_reason_mode: row?.close_reason_mode ?? 'off' } : {}),
    ...(inboxRulesEnabled() ? { instagram_quiet_messages: row?.instagram_quiet_messages ?? [] } : {}),
    ...(teamToolsEnabled() ? { route_to_contact_owner: row?.route_to_contact_owner === true, show_agent_name: row?.show_agent_name === true } : {}),
    ...(waitReplyEnabled() ? waitReplyOf(row) : {}),
  };
}

function toSettings(row: SettingsRow | undefined): WorkspaceInboxSettings {
  if (!row) return { ...switchedSettings(row), ...DEFAULT_INBOX_SETTINGS, working_hours: {}, instagram_away_message_enabled: false, away_reply_mode: 'customer', ...DEFAULT_INBOX_BEHAVIOUR };
  return {
    ...switchedSettings(row),
    timezone: row.timezone,
    working_hours: parseWorkingHours(row.working_hours) ?? {},
    away_message_enabled: row.away_message_enabled,
    away_message: row.away_message,
    auto_resolve_after_hours: row.auto_resolve_after_hours,
    sla_first_response_minutes: row.sla_first_response_minutes,
    instagram_away_message_enabled: row.instagram_away_message_enabled === true,
    agent_reply_pause_minutes: row.agent_reply_pause_minutes ?? null,
    auto_assign_mode: (AUTO_ASSIGN_MODES as readonly string[]).includes(row.auto_assign_mode) ? row.auto_assign_mode as AutoAssignMode : 'rules',
    agent_visibility: (AGENT_VISIBILITY_MODES as readonly string[]).includes(row.agent_visibility) ? row.agent_visibility as AgentVisibility : 'all',
    handoff_reminder_minutes: row.handoff_reminder_minutes ?? DEFAULT_INBOX_BEHAVIOUR.handoff_reminder_minutes,
    send_read_receipts: row.send_read_receipts === true,
    keep_customer_deleted_messages: row.keep_customer_deleted_messages === true,
    auto_assign_method: (AUTO_ASSIGN_METHODS as readonly string[]).includes(row.auto_assign_method) ? row.auto_assign_method as AutoAssignMethod : 'round_robin',
    resolve_handback_enabled: row.resolve_handback_enabled !== false,
    resolve_summary_enabled: row.resolve_summary_enabled === true,
    away_reply_mode: (AWAY_REPLY_MODES as readonly string[]).includes(row.away_reply_mode) ? row.away_reply_mode as AwayReplyMode : 'customer',
    auto_contact_owner: row.auto_contact_owner === true,
  };
}

/** Read the workspace's settings inside an existing tenant transaction (app or worker). */
export async function readInboxSettings(tx: TenantTransaction, accountId: string): Promise<WorkspaceInboxSettings> {
  const rows = await tx.$queryRaw<SettingsRow[]>`SELECT timezone,working_hours,away_message_enabled,away_message,
    auto_resolve_after_hours,sla_first_response_minutes,instagram_away_message_enabled,
    agent_reply_pause_minutes,auto_assign_mode,agent_visibility,handoff_reminder_minutes,send_read_receipts,
    keep_customer_deleted_messages,auto_assign_method,resolve_handback_enabled,resolve_summary_enabled,away_reply_mode,auto_contact_owner,
    auto_resolve_after_minutes,close_reason_mode,instagram_quiet_messages,wait_reply_whatsapp_enabled,wait_reply_instagram_enabled,
    wait_reply_text,wait_reply_minutes,wait_reply_sooner_when_offline,wait_reply_later_in_chat,
    route_to_contact_owner,show_agent_name
    FROM workspace_inbox_settings WHERE account_id=${accountId}::uuid`;
  return toSettings(rows[0]);
}

export async function loadInboxSettings(tenant: TenantContext): Promise<WorkspaceInboxSettings> {
  return withTenant(tenant, (tx) => readInboxSettings(tx, tenant.accountId));
}

function optionalInt(value: unknown, max: number, code: InboxSettingsErrorCode): number | null {
  if (value === null || value === undefined || value === '') return null;
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > max) throw new InboxSettingsError(code);
  return value as number;
}

/** The holding reply's keys of a PUT body; one that is absent keeps the stored value. While the switch is off all are ignored. */
function parseWaitReply(input: Record<string, unknown>): Partial<WaitReplySettings> {
  const given: Record<string, unknown> = {};
  if (!waitReplyEnabled()) return given;
  for (const key of WAIT_REPLY_KEYS) if (input[key] !== undefined) given[key] = input[key];
  if (given.wait_reply_text !== undefined) {
    const text = parseHoldingMessage(given.wait_reply_text);
    if (!text.ok) throw new InboxSettingsError('invalid_wait_reply_text');
    given.wait_reply_text = text.value;
  }
  const minutes = given.wait_reply_minutes;
  if (minutes !== undefined && minutes !== null && (!Number.isInteger(minutes)
    || (minutes as number) < WAIT_REPLY_MINUTES.min || (minutes as number) > WAIT_REPLY_MINUTES.max)) throw new InboxSettingsError('invalid_wait_reply_minutes');
  for (const key of WAIT_REPLY_KEYS)
    if (typeof DEFAULT_WAIT_REPLY[key] === 'boolean' && given[key] !== undefined && typeof given[key] !== 'boolean') throw new InboxSettingsError('invalid_wait_reply');
  return given;
}

/** Validate a full PUT body. Throws InboxSettingsError naming the bad field. */
export function parseInboxSettingsInput(body: unknown): InboxSettingsInput {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new InboxSettingsError('invalid_timezone');
  const input = body as Record<string, unknown>;
  if (!isValidTimeZone(input.timezone)) throw new InboxSettingsError('invalid_timezone');
  const workingHours = parseWorkingHours(input.working_hours ?? {});
  if (!workingHours) throw new InboxSettingsError('invalid_working_hours');
  if (input.away_message_enabled !== undefined && typeof input.away_message_enabled !== 'boolean')
    throw new InboxSettingsError('invalid_away_message');
  if (input.away_message !== undefined && input.away_message !== null && typeof input.away_message !== 'string')
    throw new InboxSettingsError('invalid_away_message');
  const awayMessage = typeof input.away_message === 'string' ? input.away_message.trim() : '';
  const awayEnabled = input.away_message_enabled === true;
  if (awayMessage.length > MAX_AWAY_MESSAGE || (awayEnabled && !awayMessage)) throw new InboxSettingsError('invalid_away_message');
  const instagramAway = input.instagram_away_message_enabled;
  if (instagramAway !== undefined && typeof instagramAway !== 'boolean') throw new InboxSettingsError('invalid_away_message');
  // The Instagram switch sends the same text, so it needs one too (the table's check agrees).
  if (instagramAway === true && !awayMessage) throw new InboxSettingsError('invalid_away_message');
  // Instagram carries at most 1000 UTF-8 bytes per message, fewer characters than the shared
  // limit in many scripts: a longer text would be skipped on every send, so it is refused here.
  if (instagramAway === true && !validInstagramText(awayMessage)) throw new InboxSettingsError('invalid_away_message');
  const pause = input.agent_reply_pause_minutes;
  if (pause !== undefined && pause !== null && (!Number.isInteger(pause)
    || (pause as number) < AGENT_REPLY_PAUSE_LIMITS.minMinutes || (pause as number) > AGENT_REPLY_PAUSE_LIMITS.maxMinutes))
    throw new InboxSettingsError('invalid_pause');
  const assign = input.auto_assign_mode;
  if (assign !== undefined && !(AUTO_ASSIGN_MODES as readonly unknown[]).includes(assign)) throw new InboxSettingsError('invalid_assignment');
  const visibility = input.agent_visibility;
  if (visibility !== undefined && !(AGENT_VISIBILITY_MODES as readonly unknown[]).includes(visibility)) throw new InboxSettingsError('invalid_visibility');
  const reminder = input.handoff_reminder_minutes;
  if (reminder !== undefined && (!Number.isInteger(reminder)
    || (reminder as number) < HANDOFF_REMINDER_LIMITS.minMinutes || (reminder as number) > HANDOFF_REMINDER_LIMITS.maxMinutes))
    throw new InboxSettingsError('invalid_handoff_reminder');
  const readReceipts = input.send_read_receipts;
  if (readReceipts !== undefined && typeof readReceipts !== 'boolean') throw new InboxSettingsError('invalid_read_receipts');
  const keepDeleted = input.keep_customer_deleted_messages;
  if (keepDeleted !== undefined && typeof keepDeleted !== 'boolean') throw new InboxSettingsError('invalid_keep_deleted');
  const method = input.auto_assign_method;
  if (method !== undefined && !(AUTO_ASSIGN_METHODS as readonly unknown[]).includes(method)) throw new InboxSettingsError('invalid_assignment_method');
  const handback = input.resolve_handback_enabled;
  if (handback !== undefined && typeof handback !== 'boolean') throw new InboxSettingsError('invalid_resolve_handback');
  const summary = input.resolve_summary_enabled;
  if (summary !== undefined && typeof summary !== 'boolean') throw new InboxSettingsError('invalid_resolve_summary');
  const awayMode = input.away_reply_mode;
  if (awayMode !== undefined && !(AWAY_REPLY_MODES as readonly unknown[]).includes(awayMode)) throw new InboxSettingsError('invalid_away_mode');
  const contactOwner = input.auto_contact_owner;
  if (contactOwner !== undefined && typeof contactOwner !== 'boolean') throw new InboxSettingsError('invalid_contact_owner_auto');
  // A04: while the switch is off both are ignored, whatever they hold.
  const minutes = closeToolsEnabled() ? input.auto_resolve_after_minutes : undefined;
  if (minutes !== undefined && minutes !== null && (!Number.isInteger(minutes)
    || (minutes as number) < AUTO_RESOLVE_MINUTES.min || (minutes as number) > AUTO_RESOLVE_MINUTES.max))
    throw new InboxSettingsError('invalid_auto_resolve_minutes');
  const reasonMode = closeToolsEnabled() ? input.close_reason_mode : undefined;
  if (reasonMode !== undefined && !(CLOSE_REASON_MODES as readonly unknown[]).includes(reasonMode)) throw new InboxSettingsError('invalid_close_reason_mode');
  const quiet = inboxRulesEnabled() ? input.instagram_quiet_messages : undefined;
  if (quiet !== undefined && (!Array.isArray(quiet) || !quiet.every((kind) => (QUIET_MESSAGE_KINDS as readonly unknown[]).includes(kind)))) throw new InboxSettingsError('invalid_quiet_messages');
  const routeToOwner = teamToolsEnabled() ? input.route_to_contact_owner : undefined;
  if (routeToOwner !== undefined && typeof routeToOwner !== 'boolean') throw new InboxSettingsError('invalid_route_to_contact_owner');
  const showName = teamToolsEnabled() ? input.show_agent_name : undefined;
  if (showName !== undefined && typeof showName !== 'boolean') throw new InboxSettingsError('invalid_show_agent_name');
  return {
    ...parseWaitReply(input),
    timezone: input.timezone,
    working_hours: workingHours,
    away_message_enabled: awayEnabled,
    away_message: awayMessage || null,
    auto_resolve_after_hours: typeof minutes === 'number' && input.auto_resolve_after_hours === undefined ? Math.ceil(minutes / 60)
      : optionalInt(input.auto_resolve_after_hours, MAX_AUTO_RESOLVE_HOURS, 'invalid_auto_resolve'),
    sla_first_response_minutes: optionalInt(input.sla_first_response_minutes, MAX_SLA_MINUTES, 'invalid_sla'),
    ...(instagramAway === undefined ? {} : { instagram_away_message_enabled: instagramAway }),
    ...(pause === undefined ? {} : { agent_reply_pause_minutes: pause as number | null }),
    ...(assign === undefined ? {} : { auto_assign_mode: assign as AutoAssignMode }),
    ...(visibility === undefined ? {} : { agent_visibility: visibility as AgentVisibility }),
    ...(reminder === undefined ? {} : { handoff_reminder_minutes: reminder as number }),
    ...(readReceipts === undefined ? {} : { send_read_receipts: readReceipts }),
    ...(keepDeleted === undefined ? {} : { keep_customer_deleted_messages: keepDeleted }),
    ...(method === undefined ? {} : { auto_assign_method: method as AutoAssignMethod }),
    ...(handback === undefined ? {} : { resolve_handback_enabled: handback }),
    ...(summary === undefined ? {} : { resolve_summary_enabled: summary }),
    ...(awayMode === undefined ? {} : { away_reply_mode: awayMode as AwayReplyMode }),
    ...(contactOwner === undefined ? {} : { auto_contact_owner: contactOwner }),
    ...(minutes === undefined ? {} : { auto_resolve_after_minutes: minutes as number | null }),
    ...(reasonMode === undefined ? {} : { close_reason_mode: reasonMode as CloseReasonMode }),
    ...(quiet === undefined ? {} : { instagram_quiet_messages: QUIET_MESSAGE_KINDS.filter((kind) => quiet.includes(kind)) }),
    ...(routeToOwner === undefined ? {} : { route_to_contact_owner: routeToOwner }),
    ...(showName === undefined ? {} : { show_agent_name: showName }),
  };
}

/**
 * The workspace zone to store: its current IANA name when it is an old alias, and only a name
 * Postgres also knows, because analytics and reports bucket days with AT TIME ZONE on it.
 */
async function storableTimeZone(tx: TenantTransaction, value: string): Promise<string> {
  const candidates = [...new Set([CURRENT_ZONE_NAMES[value], value].filter((z): z is string => !!z))];
  const known = await tx.$queryRaw<{ name: string }[]>`SELECT name FROM pg_timezone_names WHERE name = ANY(${candidates}::text[])`;
  const zone = candidates.find((c) => known.some((k) => k.name === c));
  if (!zone) throw new InboxSettingsError('invalid_timezone');
  return zone;
}

/**
 * Replace the settings. An input without the Instagram switch keeps the stored
 * one, except that clearing the away text also turns it off (it has nothing to send).
 * An input without a Stage 5 setting keeps the stored one (a new row gets the default).
 * A04: changed minutes also set the hours, rounded up, for older screens and for when the switch is off. Without changed
 * minutes (older screens leave them out or send back what they read) changed hours count, and the minutes are cleared.
 * The holding reply's keys are written over the stored ones; what comes out needs a text and minutes while a channel is on.
 */
export async function saveInboxSettings(tenant: TenantContext, settings: InboxSettingsInput): Promise<WorkspaceInboxSettings> {
  const instagramAway = settings.instagram_away_message_enabled ?? null;
  const pauseGiven = settings.agent_reply_pause_minutes !== undefined;
  const pause = settings.agent_reply_pause_minutes ?? null;
  const assign = settings.auto_assign_mode ?? null;
  const visibility = settings.agent_visibility ?? null;
  const reminder = settings.handoff_reminder_minutes ?? null;
  const readReceipts = settings.send_read_receipts ?? null;
  const keepDeleted = settings.keep_customer_deleted_messages ?? null;
  const method = settings.auto_assign_method ?? null;
  const handback = settings.resolve_handback_enabled ?? null;
  const summary = settings.resolve_summary_enabled ?? null;
  const awayMode = settings.away_reply_mode ?? null;
  const contactOwner = settings.auto_contact_owner ?? null;
  const reasonMode = settings.close_reason_mode ?? null;
  const quiet = settings.instagram_quiet_messages ?? null;
  const routeToOwner = settings.route_to_contact_owner ?? null;
  const showName = settings.show_agent_name ?? null;
  return withTenant(tenant, async (tx) => {
    if (reasonMode === 'compulsory' && !await hasActiveReason(tx, tenant.accountId)) throw new InboxSettingsError('close_reason_needed');
    const [row] = await tx.$queryRaw<{ minutes: number | null; hours: number | null; to_owner: boolean; show_name: boolean }[]>`SELECT auto_resolve_after_minutes AS minutes,
        auto_resolve_after_hours AS hours,route_to_contact_owner AS to_owner,show_agent_name AS show_name FROM workspace_inbox_settings WHERE account_id=${tenant.accountId}::uuid FOR UPDATE`;
    const stored = row && { hours: row.hours, minutes: storedMinutes(row.minutes, row.hours) };
    const wanted = settings.auto_resolve_after_minutes;
    const minutesChanged = wanted !== undefined && wanted !== (stored?.minutes ?? null);
    const hours = minutesChanged && wanted ? Math.ceil(wanted / 60) : settings.auto_resolve_after_hours;
    const minutes = minutesChanged ? wanted : hours === (stored?.hours ?? null) ? stored?.minutes ?? null : null;
    const timezone = await storableTimeZone(tx, settings.timezone);
    await tx.$executeRaw`INSERT INTO workspace_inbox_settings(account_id,timezone,working_hours,away_message_enabled,away_message,
        auto_resolve_after_hours,sla_first_response_minutes,instagram_away_message_enabled,
        agent_reply_pause_minutes,auto_assign_mode,agent_visibility,handoff_reminder_minutes,send_read_receipts,
        keep_customer_deleted_messages,auto_assign_method,resolve_handback_enabled,resolve_summary_enabled,away_reply_mode,auto_contact_owner,
        auto_resolve_after_minutes,close_reason_mode,instagram_quiet_messages,route_to_contact_owner,show_agent_name)
      VALUES(${tenant.accountId}::uuid,${timezone},${JSON.stringify(settings.working_hours)}::jsonb,${settings.away_message_enabled},
        ${settings.away_message},${hours},${settings.sla_first_response_minutes},
        ${settings.away_message !== null && instagramAway === true},
        ${pause}::integer,COALESCE(${assign}::text,'rules'),COALESCE(${visibility}::text,'all'),
        COALESCE(${reminder}::integer,15),COALESCE(${readReceipts}::boolean,false),
        COALESCE(${keepDeleted}::boolean,false),COALESCE(${method}::text,'round_robin'),
        COALESCE(${handback}::boolean,true),COALESCE(${summary}::boolean,false),
        COALESCE(${awayMode}::text,'customer'),COALESCE(${contactOwner}::boolean,false),
        ${minutes}::integer,COALESCE(${reasonMode}::text,'off'),COALESCE(${quiet}::text[],'{}'),COALESCE(${routeToOwner}::boolean,false),
        COALESCE(${showName}::boolean,false))
      ON CONFLICT(account_id) DO UPDATE SET timezone=EXCLUDED.timezone,working_hours=EXCLUDED.working_hours,
        away_message_enabled=EXCLUDED.away_message_enabled,away_message=EXCLUDED.away_message,
        auto_resolve_after_hours=EXCLUDED.auto_resolve_after_hours,sla_first_response_minutes=EXCLUDED.sla_first_response_minutes,
        instagram_away_message_enabled=CASE WHEN EXCLUDED.away_message IS NULL THEN false
          ELSE COALESCE(${instagramAway}::boolean, workspace_inbox_settings.instagram_away_message_enabled) END,
        agent_reply_pause_minutes=CASE WHEN ${pauseGiven}::boolean THEN EXCLUDED.agent_reply_pause_minutes
          ELSE workspace_inbox_settings.agent_reply_pause_minutes END,
        auto_assign_mode=COALESCE(${assign}::text, workspace_inbox_settings.auto_assign_mode),
        agent_visibility=COALESCE(${visibility}::text, workspace_inbox_settings.agent_visibility),
        handoff_reminder_minutes=COALESCE(${reminder}::integer, workspace_inbox_settings.handoff_reminder_minutes),
        send_read_receipts=COALESCE(${readReceipts}::boolean, workspace_inbox_settings.send_read_receipts),
        keep_customer_deleted_messages=COALESCE(${keepDeleted}::boolean, workspace_inbox_settings.keep_customer_deleted_messages),
        auto_assign_method=COALESCE(${method}::text, workspace_inbox_settings.auto_assign_method),
        resolve_handback_enabled=COALESCE(${handback}::boolean, workspace_inbox_settings.resolve_handback_enabled),
        resolve_summary_enabled=COALESCE(${summary}::boolean, workspace_inbox_settings.resolve_summary_enabled),
        away_reply_mode=COALESCE(${awayMode}::text, workspace_inbox_settings.away_reply_mode),
        auto_contact_owner=COALESCE(${contactOwner}::boolean, workspace_inbox_settings.auto_contact_owner),
        auto_resolve_after_minutes=EXCLUDED.auto_resolve_after_minutes,
        close_reason_mode=COALESCE(${reasonMode}::text, workspace_inbox_settings.close_reason_mode),
        instagram_quiet_messages=COALESCE(${quiet}::text[], workspace_inbox_settings.instagram_quiet_messages),
        route_to_contact_owner=COALESCE(${routeToOwner}::boolean, workspace_inbox_settings.route_to_contact_owner),
        show_agent_name=COALESCE(${showName}::boolean, workspace_inbox_settings.show_agent_name)`;
    // It decides who sees and answers new customers, so a change is on record.
    if (routeToOwner !== null && routeToOwner !== (row?.to_owner ?? false))
      await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
        VALUES(${tenant.accountId}::uuid,${tenant.userId ?? null}::uuid,'inbox.contact_owner_routing',${tenant.accountId},
          ${JSON.stringify({ enabled: routeToOwner })}::jsonb)`;
    // It decides what every customer reads above a reply.
    if (showName !== null && showName !== (row?.show_name ?? false))
      await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
        VALUES(${tenant.accountId}::uuid,${tenant.userId ?? null}::uuid,'inbox.show_agent_name',${tenant.accountId},
          ${JSON.stringify({ enabled: showName })}::jsonb)`;
    if (WAIT_REPLY_KEYS.some((key) => settings[key] !== undefined)) {
      // The row is this transaction's by now, so nobody else changes it in between.
      const [saved] = await tx.$queryRaw<WaitReplySettings[]>`SELECT wait_reply_whatsapp_enabled,wait_reply_instagram_enabled,wait_reply_text,wait_reply_minutes,
        wait_reply_sooner_when_offline,wait_reply_later_in_chat FROM workspace_inbox_settings WHERE account_id=${tenant.accountId}::uuid`;
      const next = { ...saved, ...Object.fromEntries(WAIT_REPLY_KEYS.filter((key) => settings[key] !== undefined).map((key) => [key, settings[key]])) } as WaitReplySettings;
      if ((next.wait_reply_whatsapp_enabled || next.wait_reply_instagram_enabled) && !(next.wait_reply_text && next.wait_reply_minutes))
        throw new InboxSettingsError('wait_reply_incomplete');
      await tx.$executeRaw`UPDATE workspace_inbox_settings SET wait_reply_whatsapp_enabled=${next.wait_reply_whatsapp_enabled},
          wait_reply_instagram_enabled=${next.wait_reply_instagram_enabled},wait_reply_text=${next.wait_reply_text},wait_reply_minutes=${next.wait_reply_minutes}::integer,
          wait_reply_sooner_when_offline=${next.wait_reply_sooner_when_offline},wait_reply_later_in_chat=${next.wait_reply_later_in_chat}
        WHERE account_id=${tenant.accountId}::uuid`;
    }
    return readInboxSettings(tx, tenant.accountId);
  });
}
