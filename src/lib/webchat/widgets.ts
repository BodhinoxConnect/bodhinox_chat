// V1.2 website chat, wave 1: the admin side of web_widgets (list, read, create, update, soft delete).
// Every function runs inside the caller's withTenant transaction (member role), filters by
// account_id and deleted_at IS NULL, and lets RLS admin_write refuse a non-admin as the second line
// of defence. Writes record an audit row (field names only, never values). Nothing is logged.
import { createHash, randomBytes } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { assertFeature, getEntitlements } from '@/lib/billing/entitlements';
import { requireItemRoom } from '@/lib/billing/limits';
import { dataError } from '@/lib/data/errors';
import type { TenantTransaction } from '@/lib/db/tenant';
import { APPEARANCE_IMAGE_MAX, mediaIdsOf, parseAppearance, parseAppearanceInput, type WidgetAppearance } from './appearance';
import { normalizeAllowedDomains, WEBCHAT_AI_DAILY_CAP_MAX, webchatAiEnabled, WIDGET_NAME_MAX } from './config';
import { aiDisplayName } from './agent-rules';
import { parseDisplayRules, parseDisplayRulesInput, type DisplayRules } from './display-rules';
import { fieldType } from '@/lib/contacts/custom-field-types';
import { MAX_CONSENT_HISTORY, parsePrechatForm, parsePrechatInput, type PrechatForm, type PrechatInput } from './prechat';

export type WebchatErrorCode = 'invalid_request' | 'invalid_domain' | 'invalid_image' | 'duplicate_name' | 'not_found'
  | 'popup_limit' | 'number_not_found';

const STATUS: Record<WebchatErrorCode, number> = { invalid_request: 400, invalid_domain: 400, invalid_image: 400, duplicate_name: 409,
  not_found: 404, popup_limit: 409, number_not_found: 400 };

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
  /** v1.5-i: set by the route (true) only while WEBCHAT_AI_ENABLED is on: the settings page offers AI replies. */
  ai_available?: boolean;
  /** v2.2-f: set by the route (true) only while WEBCHAT_POPUPS_ENABLED is on: the settings page shows the Pop-ups tab. */
  popups_available?: boolean;
}

export interface WidgetCreate { name: string; allowed_domains: string[] }
export interface WidgetPatch { name?: string; enabled?: boolean; allowed_domains?: string[]; visitor_uploads?: boolean;
  prechat_form?: PrechatInput; appearance?: WidgetAppearance; display_rules?: DisplayRules;
  /** v1.5-i: the AI answers visitors of this widget, and its replies per 24 hours (WEBCHAT_AI_ENABLED only). */
  ai_replies?: boolean; ai_daily_cap?: number;
  /** v1.5-j: the AI's name and avatar (a media library image) in the widget; null clears (WEBCHAT_AI_ENABLED only). */
  ai_display_name?: string | null; ai_avatar?: string | null }

// Control characters (NUL makes PostgreSQL refuse the text with 22021) answer 400, not 500.
const Name = z.string().trim().min(1).max(WIDGET_NAME_MAX).regex(/^[^\u0000-\u001f\u007f]+$/);
const Domains = z.array(z.string().max(300)).max(100);
const CreateBody = z.object({ name: Name, allowed_domains: Domains.optional() }).strict();
const PatchBody = z.object({ name: Name.optional(), enabled: z.boolean().optional(), allowed_domains: Domains.optional(),
  visitor_uploads: z.boolean().optional(), prechat_form: z.unknown().optional(), appearance: z.unknown().optional(),
  display_rules: z.unknown().optional(), ai_replies: z.boolean().optional(),
  ai_daily_cap: z.number().int().min(1).max(WEBCHAT_AI_DAILY_CAP_MAX).optional(),
  ai_display_name: z.string().max(200).nullable().optional(), ai_avatar: z.string().uuid().nullable().optional() })
  .strict().refine((value) => Object.keys(value).length > 0);

const DISPLAY_RULES_BYTES = 14_000;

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

/**
 * PATCH body: any of `{ name, enabled, allowed_domains, visitor_uploads, prechat_form, appearance, display_rules }`, at least one.
 * v1.5-i: also `ai_replies` and `ai_daily_cap` (1..5000), refused while WEBCHAT_AI_ENABLED is off.
 * v1.5-j: also `ai_display_name` (1..40 characters, '' or null clears) and `ai_avatar` (a media id, null clears), refused
 * while WEBCHAT_AI_ENABLED is off.
 */
export function parseWidgetPatch(body: unknown): WidgetPatch {
  const parsed = PatchBody.safeParse(body);
  if (!parsed.success) throw new WebchatError('invalid_request');
  const patch: WidgetPatch = {};
  if (parsed.data.name !== undefined) patch.name = parsed.data.name;
  if (parsed.data.enabled !== undefined) patch.enabled = parsed.data.enabled;
  if (parsed.data.allowed_domains !== undefined) patch.allowed_domains = domainsOf(parsed.data.allowed_domains);
  if (parsed.data.visitor_uploads !== undefined) patch.visitor_uploads = parsed.data.visitor_uploads;
  if (parsed.data.ai_replies !== undefined || parsed.data.ai_daily_cap !== undefined) {
    if (!webchatAiEnabled()) throw new WebchatError('invalid_request');
    if (parsed.data.ai_replies !== undefined) patch.ai_replies = parsed.data.ai_replies;
    if (parsed.data.ai_daily_cap !== undefined) patch.ai_daily_cap = parsed.data.ai_daily_cap;
  }
  if (parsed.data.ai_display_name !== undefined || parsed.data.ai_avatar !== undefined) {
    if (!webchatAiEnabled()) throw new WebchatError('invalid_request');
    const name = parsed.data.ai_display_name;
    if (name !== undefined) {
      const cleared = name === null || !name.trim();
      const clean = cleared ? null : aiDisplayName(name);
      if (!cleared && !clean) throw new WebchatError('invalid_request');
      patch.ai_display_name = clean;
    }
    if (parsed.data.ai_avatar !== undefined) patch.ai_avatar = parsed.data.ai_avatar?.toLowerCase() ?? null;
  }
  if (parsed.data.prechat_form !== undefined) {
    const form = parsePrechatInput(parsed.data.prechat_form);
    if (!form) throw new WebchatError('invalid_request');
    patch.prechat_form = form;
  }
  if (parsed.data.appearance !== undefined) {
    const appearance = parseAppearanceInput(parsed.data.appearance);
    if (!appearance) throw new WebchatError('invalid_request');
    patch.appearance = appearance;
  }
  if (parsed.data.display_rules !== undefined) {
    const rules = parseDisplayRulesInput(parsed.data.display_rules);
    // The column check is 16 KB of text, which 30 long patterns in a non-Latin script can pass.
    if (!rules || Buffer.byteLength(JSON.stringify(rules), 'utf8') > DISPLAY_RULES_BYTES) throw new WebchatError('invalid_request');
    patch.display_rules = rules;
  }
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

/**
 * v1.2-w7: a copy of one widget (domains, files setting, look, display rules, pre-chat form) under a new
 * public key, switched off, named 'X (2)', 'X (3)' ... Same plan checks as a new widget.
 */
export async function duplicateWidget(tx: TenantTransaction, ctx: { accountId: string; userId: string }, id: string): Promise<WebWidgetDetail> {
  const source = await selectWidget(tx, ctx.accountId, id);
  if (!source) throw new WebchatError('not_found');
  assertFeature(await getEntitlements(tx, ctx.accountId), 'web_chat');
  await requireItemRoom(tx, ctx.accountId, 'web_widgets');
  const names = new Set((await listWidgets(tx, ctx.accountId)).map((widget) => widget.name.toLowerCase()));
  // Cut by character, so an emoji at the edge is never halved.
  let base = '';
  for (const char of source.name) {
    if (base.length + char.length > WIDGET_NAME_MAX - 5) break;
    base += char;
  }
  const name = Array.from({ length: 19 }, (_, i) => `${base.trim()} (${i + 2})`).find((option) => !names.has(option.toLowerCase()));
  if (!name) throw new WebchatError('duplicate_name');
  const rows = await tx.$queryRaw<Row[]>(Prisma.sql`INSERT INTO web_widgets(account_id, name, public_key, enabled, allowed_domains,
      settings, appearance, display_rules, prechat_form, created_by_user_id)
    SELECT account_id, ${name}, ${newPublicKey()}, false, allowed_domains, settings, appearance, display_rules, prechat_form, ${ctx.userId}::uuid
      FROM web_widgets WHERE account_id=${ctx.accountId}::uuid AND id=${id}::uuid AND deleted_at IS NULL
    RETURNING ${DETAIL}`).catch(rethrow);
  if (!rows[0]) throw new WebchatError('not_found');
  const widget = detail(rows[0]);
  await audit(tx, ctx, 'webchat.widget_duplicated', widget.id, { source_id: source.id, fields: [] });
  return widget;
}

// The column check is 16 KB of jsonb text; old consent wordings go first when a form gets near it.
const PRECHAT_FORM_BYTES = 14_000;

/** The version of a consent wording: a new text or policy link is a new version. */
export function consentVersion(text: string, policyUrl: string | null): string {
  return `v${createHash('sha256').update(`${text}\n${policyUrl ?? ''}`).digest('hex').slice(0, 12)}`;
}

/** The form to store: the server's consent version, and the wording it replaces on top of the history. */
export function nextPrechatForm(current: PrechatForm, input: PrechatInput, now: Date = new Date()): PrechatForm {
  // Switched off, the consent keeps the version of its last wording, so nothing is lost on the way back.
  const version = input.consent.text ? consentVersion(input.consent.text, input.consent.policy_url) : '';
  const old = current.consent;
  let history = current.consent_history;
  if (old.version && old.version !== version)
    history = [{ version: old.version, text: old.text, policy_url: old.policy_url, replaced_at: now.toISOString() },
      ...history.filter((item) => item.version !== old.version)];
  history = history.filter((item) => item.version !== version).slice(0, MAX_CONSENT_HISTORY);
  const form: PrechatForm = { ...input, consent: { ...input.consent, version }, consent_history: history };
  while (form.consent_history.length && Buffer.byteLength(JSON.stringify(form), 'utf8') > PRECHAT_FORM_BYTES)
    form.consent_history = form.consent_history.slice(0, -1);
  return form;
}

/** Every question must write to a text custom field of this workspace. */
async function assertQuestionFields(tx: TenantTransaction, accountId: string, form: PrechatInput): Promise<void> {
  const ids = form.questions.map((q) => q.field_id);
  if (!ids.length) return;
  const rows = await tx.$queryRaw<{ id: string; field_type: string }[]>(Prisma.sql`SELECT id::text, field_type FROM custom_fields
    WHERE account_id=${accountId}::uuid AND id = ANY(${ids}::uuid[])`);
  const usable = new Set(rows.filter((row) => fieldType(row) === 'text').map((row) => row.id));
  if (!ids.every((id) => usable.has(id))) throw new WebchatError('invalid_request');
}

/**
 * Every picture must be a live image of this workspace's media library, up to 1 MB: never a customer's chat
 * photo or a visitor's upload, because the asset route serves it to anyone. `kept` (already on the widget) may
 * have left the library, since deleting a picture in use only hides it. FOR SHARE makes a library delete
 * (FOR UPDATE) wait for this save and then see the widget's reference, or this save see the deletion.
 */
async function assertImages(tx: TenantTransaction, accountId: string, ids: string[], kept: string[]): Promise<void> {
  if (!ids.length) return;
  const rows = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`SELECT id::text FROM media_objects
    WHERE account_id=${accountId}::uuid AND id = ANY(${ids}::uuid[]) AND deleted_at IS NULL
      AND (in_library OR id = ANY(${kept}::uuid[]))
      AND content_type IN ('image/png','image/jpeg','image/webp','image/gif') AND byte_size <= ${APPEARANCE_IMAGE_MAX}
    ORDER BY id FOR SHARE`);
  if (rows.length !== ids.length) throw new WebchatError('invalid_image');
}

/** Turning a widget off needs no plan feature (a workspace that lost the plan can still switch it off). */
export async function updateWidget(tx: TenantTransaction, ctx: { accountId: string; userId: string }, id: string,
  patch: WidgetPatch): Promise<WebWidgetDetail> {
  const keys = Object.keys(patch);
  const onlyDisabling = keys.length === 1 && patch.enabled === false;
  const entitlements = onlyDisabling ? null : await getEntitlements(tx, ctx.accountId);
  if (entitlements) assertFeature(entitlements, 'web_chat');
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
  // Every settings key changes in one assignment (a column can be set once per UPDATE).
  let settings: Prisma.Sql | null = null;
  if (patch.visitor_uploads !== undefined && patch.visitor_uploads !== (current.settings?.visitor_uploads === true)) {
    settings = Prisma.sql`jsonb_set(${settings ?? Prisma.sql`settings`},'{visitor_uploads}',to_jsonb(${patch.visitor_uploads}::boolean))`;
    fields.push('visitor_uploads');
  }
  // v1.5-i: AI replies (off unless settings.ai_replies is exactly true; turning on needs the plan's AI replies) and the
  // widget's daily AI reply cap; audited as the field names only.
  if (patch.ai_replies !== undefined && patch.ai_replies !== (current.settings?.ai_replies === true)) {
    if (patch.ai_replies && entitlements) assertFeature(entitlements, 'ai_assistant');
    settings = Prisma.sql`jsonb_set(${settings ?? Prisma.sql`settings`},'{ai_replies}',to_jsonb(${patch.ai_replies}::boolean))`;
    fields.push('ai_replies');
  }
  if (patch.ai_daily_cap !== undefined && patch.ai_daily_cap !== current.settings?.ai_daily_cap) {
    settings = Prisma.sql`jsonb_set(${settings ?? Prisma.sql`settings`},'{ai_daily_cap}',to_jsonb(${patch.ai_daily_cap}::int))`;
    fields.push('ai_daily_cap');
  }
  // v1.5-j: the AI's name and avatar in the widget; a new avatar must be a live library image (assertImages). Field names only.
  const storedName = typeof current.settings?.ai_display_name === 'string' ? current.settings.ai_display_name : null;
  if (patch.ai_display_name !== undefined && patch.ai_display_name !== storedName) {
    settings = patch.ai_display_name === null ? Prisma.sql`(${settings ?? Prisma.sql`settings`}) - 'ai_display_name'`
      : Prisma.sql`jsonb_set(${settings ?? Prisma.sql`settings`},'{ai_display_name}',to_jsonb(${patch.ai_display_name}::text))`;
    fields.push('ai_display_name');
  }
  const storedAvatar = typeof current.settings?.ai_avatar === 'string' ? current.settings.ai_avatar : null;
  if (patch.ai_avatar !== undefined && patch.ai_avatar !== storedAvatar) {
    if (patch.ai_avatar) await assertImages(tx, ctx.accountId, [patch.ai_avatar], storedAvatar ? [storedAvatar] : []);
    settings = patch.ai_avatar === null ? Prisma.sql`(${settings ?? Prisma.sql`settings`}) - 'ai_avatar'`
      : Prisma.sql`jsonb_set(${settings ?? Prisma.sql`settings`},'{ai_avatar}',to_jsonb(${patch.ai_avatar}::text))`;
    fields.push('ai_avatar');
  }
  if (settings) sets.push(Prisma.sql`settings=${settings}`);
  // v1.2-w5: the pre-chat form; audited as the field name only, never its text.
  if (patch.prechat_form !== undefined) {
    const stored = parsePrechatForm(current.prechat_form);
    const next = nextPrechatForm(stored, patch.prechat_form);
    await assertQuestionFields(tx, ctx.accountId, patch.prechat_form);
    // `next` and `stored` list their keys in the order they were built, so compare through one reader.
    if (JSON.stringify(parsePrechatForm(next)) !== JSON.stringify(stored)) {
      sets.push(Prisma.sql`prechat_form=${JSON.stringify(next)}::jsonb`);
      fields.push('prechat_form');
    }
  }
  // v1.2-w6: the look and texts; audited as the field name only.
  if (patch.appearance !== undefined) {
    const stored = parseAppearance(current.appearance);
    if (JSON.stringify(patch.appearance) !== JSON.stringify(stored)) {
      // Hiding the branding is checked when it is switched on; a kept `true` has no effect without the
      // feature (publicAppearance), so a workspace that lost it can still change everything else.
      if (entitlements && patch.appearance.hide_branding && !stored.hide_branding) assertFeature(entitlements, 'web_chat_unbranded');
      await assertImages(tx, ctx.accountId, mediaIdsOf(patch.appearance), mediaIdsOf(stored));
      sets.push(Prisma.sql`appearance=${JSON.stringify(patch.appearance)}::jsonb`);
      fields.push('appearance');
    }
  }
  // v1.2-w7: where, when and how the widget appears; audited as the field name only.
  if (patch.display_rules !== undefined) {
    const next = JSON.stringify(patch.display_rules);
    if (next !== JSON.stringify(parseDisplayRules(current.display_rules))) {
      sets.push(Prisma.sql`display_rules=${next}::jsonb`);
      fields.push('display_rules');
    }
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
