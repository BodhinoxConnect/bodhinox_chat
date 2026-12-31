// A06 (123, 135), behind FLOW_MANAGE_TOOLS_ENABLED (extra-steps-flag.ts): the workspace's switch for keyword replies and its own
// order of flows (automation_settings, no row = today's behaviour), and each member's starred flows (member_preferences).
//
//   Keyword replies off: no flow and no older rule starts because of a word in a chat message (engine/entry.ts,
//     automations/engine.ts); the message goes on as if no word matched. A tap on a button, comments, story replies, stop and
//     start words, hand-over words and flows that already run are not touched.
//   Order: which flow is asked first inside one kind of trigger (triggers.ts byPrecedence, comment-matching.ts
//     rankCommentFlows). Flows without a place come after the others, oldest first.
//
// The engine reads both for every message, so a change counts at once. Ids of flows that are gone are left out when a screen
// reads them and dropped at the next change; for the engine they are harmless.
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { NotDispatchedError } from '@/lib/jobs/dispatch';
import { flowManageToolsEnabled } from './extra-steps-flag';
import { effectiveTriggers, orderKind, type OrderKind } from './flow-triggers';
import type { FlowChannelScope } from './types';

/** The table's checks hold the same numbers. */
export const MAX_FLOW_ORDER = 500;
export const MAX_FAVOURITE_FLOWS = 100;

// ---------------------------------------------------------------- the engine

export interface EngineFlowSettings { keywordRepliesOff: boolean; flowOrder: readonly string[] }

const UNREAD = 'Automation settings lookup failed';
/** Whether this is the engine's failed read of the settings. Nothing was decided or sent, so the job tries again: "on" is never guessed. */
export const isFlowSettingsUnread = (error: unknown): boolean => error instanceof Error && error.message === UNREAD;

async function engineSettings(tx: TenantTransaction, accountId: string): Promise<EngineFlowSettings> {
  const [row] = await tx.$queryRaw<{ off: boolean; flow_order: string[] }[]>`SELECT keyword_replies_off AS off,flow_order::text[] AS flow_order
    FROM automation_settings WHERE account_id=${accountId}::uuid`;
  return { keywordRepliesOff: row?.off === true, flowOrder: row?.flow_order ?? [] };
}

/** What counts for a chat message now; the defaults, without a query, while the switch is off. */
export async function flowSettingsForEngine(accountId: string): Promise<EngineFlowSettings> {
  if (!flowManageToolsEnabled()) return { keywordRepliesOff: false, flowOrder: [] };
  try {
    return await withTenant({ accountId, role: 'owner' }, (tx) => engineSettings(tx, accountId), getWorkerPrisma());
  } catch {
    console.error('[flows] automation settings lookup failed', { accountId });
    throw new NotDispatchedError(UNREAD);
  }
}

/** A flow's place in the own order; every flow without one shares the place after the last. */
export function placeIn(order: readonly string[]): (flowId: string) => number {
  const places = new Map(order.map((id, index) => [id, index]));
  return (flowId) => places.get(flowId) ?? order.length;
}

/** The own order for a caller with its own transaction (comments); empty, without a query, while the switch is off. */
export async function flowOrderOf(tx: TenantTransaction, accountId: string): Promise<readonly string[]> {
  return flowManageToolsEnabled() ? (await engineSettings(tx, accountId)).flowOrder : [];
}

// ---------------------------------------------------------------- the screens

export type FlowSettingsErrorCode = 'invalid_settings' | 'order_too_long' | 'flow_not_found' | 'order_changed' | 'favourites_limit';
const STATUS: Record<FlowSettingsErrorCode, number> = {
  invalid_settings: 400, order_too_long: 400, flow_not_found: 404, order_changed: 409, favourites_limit: 409,
};

export class FlowSettingsError extends Error {
  readonly status: number;
  /** `flowOrder`: the order as it is now, only with order_changed. */
  constructor(readonly code: FlowSettingsErrorCode, readonly flowOrder?: string[]) {
    super(code);
    this.name = 'FlowSettingsError';
    this.status = STATUS[code];
  }
}

export interface FlowSettings {
  keyword_replies_off: boolean;
  /** When and by whom the switch was last changed; null when never, the name also when it cannot be read any more. */
  keyword_replies_changed_at: string | null;
  keyword_replies_changed_by: string | null;
  /** Flow ids of all channels, first first. */
  flow_order: string[];
}

/**
 * A live flow as the order window lists it. `kinds`: what starts it (ORDER_KINDS), read from the version that is live.
 * `draft_differs`: its draft has other triggers than that version, so a screen that shows drafts does not show what is live.
 */
export interface LiveFlow { id: string; name: string; channel: FlowChannelScope; kinds: OrderKind[]; draft_differs: boolean }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const invalid = () => new FlowSettingsError('invalid_settings');

/** A list of ids, lower-cased, each once; null when it is not one. */
function idList(value: unknown): string[] | null {
  if (!Array.isArray(value) || !value.every((id) => typeof id === 'string' && UUID.test(id))) return null;
  const ids = value.map((id: string) => id.toLowerCase());
  return new Set(ids).size === ids.length ? ids : null;
}

/** The JSON object body; refused unless its keys are exactly one of these sets. */
function fields(body: unknown, ...allowed: string[][]): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalid();
  const keys = Object.keys(body).sort().join();
  if (!allowed.some((set) => [...set].sort().join() === keys)) throw invalid();
  return body as Record<string, unknown>;
}

async function readSettings(tx: TenantTransaction, accountId: string): Promise<FlowSettings> {
  const [row] = await tx.$queryRaw<{ off: boolean; changed_at: Date | null; changed_by: string | null; flow_order: string[] }[]>`
    SELECT s.keyword_replies_off AS off,s.keyword_replies_changed_at AS changed_at,
      (SELECT p.full_name FROM profiles p WHERE p.user_id=s.keyword_replies_changed_by) AS changed_by,
      ARRAY(SELECT o.id::text FROM unnest(s.flow_order) WITH ORDINALITY AS o(id,n)
        JOIN flows f ON f.account_id=s.account_id AND f.id=o.id ORDER BY o.n) AS flow_order
    FROM automation_settings s WHERE s.account_id=${accountId}::uuid`;
  return { keyword_replies_off: row?.off ?? false, keyword_replies_changed_at: row?.changed_at?.toISOString() ?? null,
    keyword_replies_changed_by: row?.changed_by ?? null, flow_order: row?.flow_order ?? [] };
}

/** The member's starred flows that still exist, oldest star first. */
async function readFavourites(tx: TenantTransaction, accountId: string, userId: string): Promise<string[]> {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT o.id::text AS id FROM member_preferences m,
      unnest(m.favourite_flows) WITH ORDINALITY AS o(id,n) JOIN flows f ON f.account_id=${accountId}::uuid AND f.id=o.id
    WHERE m.account_id=${accountId}::uuid AND m.user_id=${userId}::uuid ORDER BY o.n`;
  return rows.map((row) => row.id);
}

/** How many of these flows are this workspace's; another workspace's id is not. */
async function countFlows(tx: TenantTransaction, accountId: string, ids: string[]): Promise<number> {
  const [{ count }] = await tx.$queryRaw<{ count: number }[]>`SELECT count(*)::int AS count FROM flows
    WHERE account_id=${accountId}::uuid AND id=ANY(${ids}::uuid[])`;
  return count;
}

/** Every live flow that has a place in an order, oldest first: the order the engine asks them in when none is set. */
async function readLiveFlows(tx: TenantTransaction, accountId: string): Promise<LiveFlow[]> {
  const rows = await tx.$queryRaw<{ id: string; name: string; channel: FlowChannelScope; draft_differs: boolean; trigger_type: string; trigger_config: unknown; extra_triggers: unknown }[]>`
    SELECT f.id::text AS id,f.name,COALESCE(v.channel_scope,f.channel_scope) AS channel,COALESCE(v.trigger_type,f.trigger_type) AS trigger_type,
      COALESCE(v.trigger_config,f.trigger_config) AS trigger_config,COALESCE(v.extra_triggers,f.extra_triggers) AS extra_triggers,
      v.id IS NOT NULL AND (v.trigger_type,v.trigger_config,v.extra_triggers) IS DISTINCT FROM (f.trigger_type,f.trigger_config,f.extra_triggers) AS draft_differs
    FROM flows f LEFT JOIN flow_versions v ON v.account_id=f.account_id AND v.id=f.published_version_id AND v.flow_id=f.id
    WHERE f.account_id=${accountId}::uuid AND f.status='active' ORDER BY f.created_at,f.id`;
  return rows.map(({ id, name, channel, draft_differs, ...row }) => ({ id, name, channel, draft_differs,
    kinds: [...new Set(effectiveTriggers(row).map(orderKind).filter((kind) => kind !== null))] })).filter((flow) => flow.kinds.length > 0);
}

function member(tenant: TenantContext): string {
  if (!tenant.userId) throw new Error('A member identity is required');
  return tenant.userId;
}

/** `withFlows`: also the live flows, from the same moment as the order. */
export async function loadFlowSettings(tenant: TenantContext, withFlows = false): Promise<FlowSettings & { favourite_flows: string[]; live_flows?: LiveFlow[] }> {
  const userId = member(tenant);
  return withTenant(tenant, async (tx) => ({
    ...await readSettings(tx, tenant.accountId), favourite_flows: await readFavourites(tx, tenant.accountId, userId),
    ...(withFlows ? { live_flows: await readLiveFlows(tx, tenant.accountId) } : {}),
  }));
}

/**
 * Saves `{ keyword_replies_off }` or `{ flow_order, previous_order }`, never both. `previous_order` is the order the screen
 * read: when somebody changed it meanwhile, nothing is saved and the error carries the order as it is now. Audited, ids and
 * numbers only; saving what is already there changes and audits nothing.
 */
export async function saveFlowSettings(tenant: TenantContext, body: unknown): Promise<FlowSettings> {
  const userId = member(tenant);
  const input = fields(body, ['keyword_replies_off'], ['flow_order', 'previous_order']);
  const off = input.keyword_replies_off;
  const order = idList(input.flow_order), previous = idList(input.previous_order);
  if (off === undefined ? !order || !previous : typeof off !== 'boolean') throw invalid();
  if (order && order.length > MAX_FLOW_ORDER) throw new FlowSettingsError('order_too_long');
  return withTenant(tenant, async (tx) => {
    const { accountId } = tenant;
    const audit = (action: string, metadata: object) => tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
      VALUES(${accountId}::uuid,${userId}::uuid,${action},${accountId},${JSON.stringify(metadata)}::jsonb)`;
    // One change at a time: the second one waits here and then reads what the first one saved.
    await tx.$executeRaw`INSERT INTO automation_settings(account_id) VALUES(${accountId}::uuid) ON CONFLICT DO NOTHING`;
    await tx.$queryRaw`SELECT 1 AS one FROM automation_settings WHERE account_id=${accountId}::uuid FOR UPDATE`;
    const current = await readSettings(tx, accountId);
    if (typeof off === 'boolean') {
      if (off === current.keyword_replies_off) return current;
      await tx.$executeRaw`UPDATE automation_settings SET keyword_replies_off=${off},keyword_replies_changed_at=now(),
        keyword_replies_changed_by=${userId}::uuid WHERE account_id=${accountId}::uuid`;
      await audit('flows.keyword_replies', { enabled: !off });
    } else {
      if (previous!.join() !== current.flow_order.join()) throw new FlowSettingsError('order_changed', current.flow_order);
      if (await countFlows(tx, accountId, order!) !== order!.length) throw new FlowSettingsError('flow_not_found');
      if (order!.join() === current.flow_order.join()) return current;
      await tx.$executeRaw`UPDATE automation_settings SET flow_order=${order}::uuid[] WHERE account_id=${accountId}::uuid`;
      await audit('flows.order', { flows: order!.length });
    }
    return readSettings(tx, accountId);
  });
}

/** Stars or unstars one flow `{ flow_id, favourite }` for this member alone; idempotent. Taking a star off a flow that is gone is fine. */
export async function setFavouriteFlow(tenant: TenantContext, body: unknown): Promise<string[]> {
  const userId = member(tenant);
  const { flow_id: flowId, favourite } = fields(body, ['flow_id', 'favourite']);
  if (typeof flowId !== 'string' || !UUID.test(flowId) || typeof favourite !== 'boolean') throw invalid();
  const id = flowId.toLowerCase(), { accountId } = tenant;
  return withTenant(tenant, async (tx) => {
    if (favourite && !await countFlows(tx, accountId, [id])) throw new FlowSettingsError('flow_not_found');
    // The row stays locked from here on, so two open windows add to the same list.
    await tx.$executeRaw`INSERT INTO member_preferences(account_id,user_id) VALUES(${accountId}::uuid,${userId}::uuid) ON CONFLICT DO NOTHING`;
    await tx.$queryRaw`SELECT 1 AS one FROM member_preferences WHERE account_id=${accountId}::uuid AND user_id=${userId}::uuid FOR UPDATE`;
    const current = await readFavourites(tx, accountId, userId);
    if (current.includes(id) === favourite) return current;
    const next = favourite ? [...current, id] : current.filter((other) => other !== id);
    if (next.length > MAX_FAVOURITE_FLOWS) throw new FlowSettingsError('favourites_limit');
    await tx.$executeRaw`UPDATE member_preferences SET favourite_flows=${next}::uuid[] WHERE account_id=${accountId}::uuid AND user_id=${userId}::uuid`;
    return next;
  });
}
