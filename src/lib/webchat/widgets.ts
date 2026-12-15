// V1.2 website chat, wave 1: the admin side of web_widgets (list, read, create, update, soft delete).
// Every function runs inside the caller's withTenant transaction (member role), filters by
// account_id and deleted_at IS NULL, and lets RLS admin_write refuse a non-admin as the second line
// of defence. Writes record an audit row (field names only, never values). Nothing is logged.
import { randomBytes } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { assertFeature, getEntitlements } from '@/lib/billing/entitlements';
import { requireItemRoom } from '@/lib/billing/limits';
import { dataError } from '@/lib/data/errors';
import type { TenantTransaction } from '@/lib/db/tenant';
import { normalizeAllowedDomains, WIDGET_NAME_MAX } from './config';

export type WebchatErrorCode = 'invalid_request' | 'invalid_domain' | 'duplicate_name' | 'not_found';

const STATUS: Record<WebchatErrorCode, number> = { invalid_request: 400, invalid_domain: 400, duplicate_name: 409, not_found: 404 };

export class WebchatError extends Error {
  readonly status: number;
  constructor(readonly code: WebchatErrorCode) {
    super(code);
    this.name = 'WebchatError';
    this.status = STATUS[code];
  }
}

/** A widget as the list shows it. */
export interface WebWidgetSummary {
  id: string;
  name: string;
  public_key: string;
  enabled: boolean;
  allowed_domains: string[];
  created_at: string;
  updated_at: string;
}

/** A widget with its per-tab settings (each a JSON object). */
export interface WebWidgetDetail extends WebWidgetSummary {
  settings: Record<string, unknown>;
  appearance: Record<string, unknown>;
  display_rules: Record<string, unknown>;
  prechat_form: Record<string, unknown>;
}

export interface WidgetCreate { name: string; allowed_domains: string[] }
export interface WidgetPatch { name?: string; enabled?: boolean; allowed_domains?: string[]; visitor_uploads?: boolean }

// Control characters (NUL makes PostgreSQL refuse the text with 22021) answer 400, not 500.
const Name = z.string().trim().min(1).max(WIDGET_NAME_MAX).regex(/^[^\u0000-\u001f\u007f]+$/);
const Domains = z.array(z.string().max(300)).max(100);
const CreateBody = z.object({ name: Name, allowed_domains: Domains.optional() }).strict();
const PatchBody = z.object({ name: Name.optional(), enabled: z.boolean().optional(), allowed_domains: Domains.optional(),
  visitor_uploads: z.boolean().optional() })
  .strict().refine((value) => Object.keys(value).length > 0);

function domainsOf(input: string[] | undefined): string[] | undefined {
  if (input === undefined) return undefined;
  const domains = normalizeAllowedDomains(input);
  if (!domains) throw new WebchatError('invalid_domain');
  return domains;
}

/** POST body: `{ name, allowed_domains? }`. */
export function parseWidgetCreate(body: unknown): WidgetCreate {
  const parsed = CreateBody.safeParse(body);
  if (!parsed.success) throw new WebchatError('invalid_request');
  return { name: parsed.data.name, allowed_domains: domainsOf(parsed.data.allowed_domains) ?? [] };
}

/** PATCH body: any of `{ name, enabled, allowed_domains, visitor_uploads }`, at least one. */
export function parseWidgetPatch(body: unknown): WidgetPatch {
  const parsed = PatchBody.safeParse(body);
  if (!parsed.success) throw new WebchatError('invalid_request');
  const patch: WidgetPatch = {};
  if (parsed.data.name !== undefined) patch.name = parsed.data.name;
  if (parsed.data.enabled !== undefined) patch.enabled = parsed.data.enabled;
  if (parsed.data.allowed_domains !== undefined) patch.allowed_domains = domainsOf(parsed.data.allowed_domains);
  if (parsed.data.visitor_uploads !== undefined) patch.visitor_uploads = parsed.data.visitor_uploads;
  return patch;
}

/** A new public key: 'wk_' + 24 base64url characters (an identifier, not a secret). */
export function newPublicKey(): string {
  return `wk_${randomBytes(18).toString('base64url')}`;
}

const SUMMARY = Prisma.sql`id::text, name, public_key, enabled, allowed_domains, created_at, updated_at`;
const DETAIL = Prisma.sql`${SUMMARY}, settings, appearance, display_rules, prechat_form`;

type Row = Omit<WebWidgetDetail, 'created_at' | 'updated_at'> & { created_at: Date | string; updated_at: Date | string };
const iso = (value: Date | string) => (value instanceof Date ? value.toISOString() : value);
function summary(row: Row): WebWidgetSummary {
  return { id: row.id, name: row.name, public_key: row.public_key, enabled: row.enabled, allowed_domains: row.allowed_domains ?? [],
    created_at: iso(row.created_at), updated_at: iso(row.updated_at) };
}
function detail(row: Row): WebWidgetDetail {
  return { ...summary(row), settings: row.settings ?? {}, appearance: row.appearance ?? {},
    display_rules: row.display_rules ?? {}, prechat_form: row.prechat_form ?? {} };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function selectWidget(tx: TenantTransaction, accountId: string, id: string, lock = false): Promise<Row | null> {
  if (!UUID.test(id)) return null;
  const rows = await tx.$queryRaw<Row[]>(Prisma.sql`SELECT ${DETAIL} FROM web_widgets
    WHERE account_id=${accountId}::uuid AND id=${id}::uuid AND deleted_at IS NULL ${lock ? Prisma.sql`FOR UPDATE` : Prisma.empty}`);
  return rows[0] ?? null;
}

async function assertNameFree(tx: TenantTransaction, accountId: string, name: string, exceptId: string | null): Promise<void> {
  const rows = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`SELECT id::text FROM web_widgets
    WHERE account_id=${accountId}::uuid AND deleted_at IS NULL AND lower(name)=lower(${name})
      AND (${exceptId}::uuid IS NULL OR id <> ${exceptId}::uuid)`);
  if (rows.length) throw new WebchatError('duplicate_name');
}

/** A unique-name race (web_widgets_account_name) becomes duplicate_name. */
function rethrow(error: unknown): never {
  if (!(error instanceof WebchatError) && dataError(error).code === '23505') throw new WebchatError('duplicate_name');
  throw error;
}

const audit = (tx: TenantTransaction, ctx: { accountId: string; userId: string }, action: string, id: string,
  metadata: Record<string, unknown>) =>
  tx.$executeRaw(Prisma.sql`INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
    VALUES(${ctx.accountId}::uuid, ${ctx.userId}::uuid, ${action}, ${id}, ${JSON.stringify(metadata)}::jsonb)`);

/** The workspace's live widgets, oldest first. */
export async function listWidgets(tx: TenantTransaction, accountId: string): Promise<WebWidgetSummary[]> {
  const rows = await tx.$queryRaw<Row[]>(Prisma.sql`SELECT ${SUMMARY} FROM web_widgets
    WHERE account_id=${accountId}::uuid AND deleted_at IS NULL ORDER BY created_at, id`);
  return rows.map(summary);
}

/** One live widget of this workspace; not_found for a deleted one, another workspace's or a malformed id. */
export async function getWidget(tx: TenantTransaction, accountId: string, id: string): Promise<WebWidgetDetail> {
  const row = await selectWidget(tx, accountId, id);
  if (!row) throw new WebchatError('not_found');
  return detail(row);
}

/** Needs the web_chat plan feature and room under web_widgets (402 plan_limit otherwise). */
export async function createWidget(tx: TenantTransaction, ctx: { accountId: string; userId: string },
  input: WidgetCreate): Promise<WebWidgetDetail> {
  assertFeature(await getEntitlements(tx, ctx.accountId), 'web_chat');
  await requireItemRoom(tx, ctx.accountId, 'web_widgets');
  await assertNameFree(tx, ctx.accountId, input.name, null);
  const rows = await tx.$queryRaw<Row[]>(Prisma.sql`INSERT INTO web_widgets(account_id, name, public_key, allowed_domains, created_by_user_id)
    VALUES(${ctx.accountId}::uuid, ${input.name}, ${newPublicKey()}, ${input.allowed_domains}::text[], ${ctx.userId}::uuid)
    RETURNING ${DETAIL}`).catch(rethrow);
  const widget = detail(rows[0]);
  await audit(tx, ctx, 'webchat.widget_created', widget.id, { fields: ['name', 'allowed_domains'], enabled: widget.enabled });
  return widget;
}

/** Turning a widget off needs no plan feature (a workspace that lost the plan can still switch it off). */
export async function updateWidget(tx: TenantTransaction, ctx: { accountId: string; userId: string }, id: string,
  patch: WidgetPatch): Promise<WebWidgetDetail> {
  const keys = Object.keys(patch);
  const onlyDisabling = keys.length === 1 && patch.enabled === false;
  if (!onlyDisabling) assertFeature(await getEntitlements(tx, ctx.accountId), 'web_chat');
  const current = await selectWidget(tx, ctx.accountId, id, true);
  if (!current) throw new WebchatError('not_found');
  const sets: Prisma.Sql[] = [];
  const fields: string[] = [];
  if (patch.name !== undefined && patch.name !== current.name) {
    if (patch.name.toLowerCase() !== current.name.toLowerCase()) await assertNameFree(tx, ctx.accountId, patch.name, id);
    sets.push(Prisma.sql`name=${patch.name}`);
    fields.push('name');
  }
  if (patch.enabled !== undefined && patch.enabled !== current.enabled) {
    sets.push(Prisma.sql`enabled=${patch.enabled}`);
    fields.push('enabled');
  }
  if (patch.allowed_domains !== undefined && patch.allowed_domains.join(' ') !== (current.allowed_domains ?? []).join(' ')) {
    sets.push(Prisma.sql`allowed_domains=${patch.allowed_domains}::text[]`);
    fields.push('allowed_domains');
  }
  // v1.2-w3: visitor uploads, off unless settings.visitor_uploads is exactly true.
  if (patch.visitor_uploads !== undefined && patch.visitor_uploads !== (current.settings?.visitor_uploads === true)) {
    sets.push(Prisma.sql`settings=jsonb_set(settings,'{visitor_uploads}',to_jsonb(${patch.visitor_uploads}::boolean))`);
    fields.push('visitor_uploads');
  }
  if (!sets.length) return detail(current);
  const rows = await tx.$queryRaw<Row[]>(Prisma.sql`UPDATE web_widgets SET ${Prisma.join(sets, ', ')}
    WHERE account_id=${ctx.accountId}::uuid AND id=${id}::uuid AND deleted_at IS NULL RETURNING ${DETAIL}`).catch(rethrow);
  if (!rows[0]) throw new WebchatError('not_found');
  const widget = detail(rows[0]);
  await audit(tx, ctx, 'webchat.widget_updated', id, { fields, enabled: widget.enabled });
  return widget;
}

/** Soft delete (conversations keep their widget); frees the name and the plan slot. No plan check. */
export async function deleteWidget(tx: TenantTransaction, ctx: { accountId: string; userId: string }, id: string): Promise<void> {
  if (!UUID.test(id)) throw new WebchatError('not_found');
  const count = await tx.$executeRaw(Prisma.sql`UPDATE web_widgets SET deleted_at=now(), enabled=false
    WHERE account_id=${ctx.accountId}::uuid AND id=${id}::uuid AND deleted_at IS NULL`);
  if (!count) throw new WebchatError('not_found');
  await audit(tx, ctx, 'webchat.widget_deleted', id, {});
}
