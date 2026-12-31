/**
 * Managing the workspace's tags (A07, 150): the list with its number of contacts, where a tag is used, changing one, and changing or
 * deleting up to 100 in one request. Every member reads; admins change, as the row policy of `tags` says too. Changing or deleting a
 * tag is no "tag removed": no flow, rule or webhook starts. Audit rows and logs hold ids and counts, never a tag's name.
 */
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { errorCode } from '@/lib/ops/error-scrub';

export const MAX_TAGS_AT_ONCE = 100;
/** As the public API takes them. */
export const MAX_TAG_NAME = 100;
export const MAX_TAG_CATEGORY = 40;
export const MAX_TAG_DESCRIPTION = 200;
export const MAX_TAG_BODY = 8192;
/** The uses named for each tag; the total is always there. */
export const MAX_TAG_USES = 20;
/** A bulk request starts no further step after this, so one that waits for a lock still answers. */
const BULK_MS = 60_000;

export interface ManagedTag {
  id: string;
  name: string;
  color: string;
  category: string | null;
  emoji: string | null;
  description: string | null;
  /** v3.4-b: the AI may take it off a contact, and when. Read here for the tag window; saved through the data client. */
  ai_may_remove: boolean;
  ai_remove_when: string | null;
  created_at: Date;
  archived_at: Date | null;
  contacts: number;
}
export type TagUseKind = 'segment' | 'flow' | 'automation' | 'inbox_rule' | 'routing_rule' | 'sequence';
export interface TagUsage {
  id: string;
  name: string;
  contacts: number;
  used_by: { kind: TagUseKind; id: string; name: string }[];
  used_by_total: number;
}
export interface TagBulkResult {
  done: number;
  failed: { id: string; name: string; code: 'not_found' | 'failed' }[];
}

export type TagErrorCode = 'invalid_tag' | 'name_required' | 'name_too_long' | 'too_many' | 'name_taken' | 'not_found';
const STATUS: Record<TagErrorCode, number> = { invalid_tag: 400, name_required: 400, name_too_long: 400, too_many: 400, name_taken: 409, not_found: 404 };
export class TagManageError extends Error {
  readonly status: number;
  constructor(readonly code: TagErrorCode) {
    super(code);
    this.name = 'TagManageError';
    this.status = STATUS[code];
  }
}

const plain = (text: string) => text.replace(/\p{Cc}+/gu, ' ').trim();
/** Exactly one emoji, flags and joined ones too. Not a literal: the build target does not know the `v` flag. */
const ONE_EMOJI = new RegExp('^\\p{RGI_Emoji}$', 'v');
/** Empty text and null both clear the value. */
const optional = (max: number) => z.string().transform(plain).refine((text) => text.length <= max).transform((text) => text || null).nullable();
const color = z.string().regex(/^#[0-9a-f]{6}$/i);
const category = optional(MAX_TAG_CATEGORY);
const changeSchema = z.strictObject({
  name: z.string().transform(plain).optional(),
  color: color.optional(),
  category: category.optional(),
  emoji: z.string().trim().refine((text) => !text || ONE_EMOJI.test(text)).transform((text) => text || null).nullable().optional(),
  description: optional(MAX_TAG_DESCRIPTION).optional(),
});
type TagChange = z.infer<typeof changeSchema>;
const hasOne = (change: object) => Object.values(change).some((value) => value !== undefined);
const idsSchema = z.array(z.string().uuid().toLowerCase()).min(1).transform((ids) => [...new Set(ids)]);
const bulkSchema = z.strictObject({
  ids: idsSchema,
  action: z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('update'), color: color.optional(), category: category.optional() }),
    z.strictObject({ type: z.literal('delete') }),
  ]),
});

function parse<T>(schema: z.ZodType<T>, raw: unknown): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new TagManageError('invalid_tag');
  return parsed.data;
}
function atMost(ids: string[]): string[] {
  if (ids.length > MAX_TAGS_AT_ONCE) throw new TagManageError('too_many');
  return ids;
}

/** The workspace's tags, or those of `ids` it has. */
async function selectTags(tx: TenantTransaction, accountId: string, ids?: string[]): Promise<ManagedTag[]> {
  const only = (column: Prisma.Sql) => (ids ? Prisma.sql`AND ${column}=ANY(${ids}::uuid[])` : Prisma.empty);
  return tx.$queryRaw<ManagedTag[]>`SELECT t.id::text AS id, t.name, t.color, t.category, t.emoji, t.description, t.ai_may_remove, t.ai_remove_when, t.created_at, t.archived_at,
      COALESCE(c.contacts, 0) AS contacts
    FROM tags t LEFT JOIN (SELECT tag_id, count(*)::int AS contacts FROM contact_tags
      WHERE account_id=${accountId}::uuid ${only(Prisma.sql`tag_id`)} GROUP BY tag_id) c ON c.tag_id=t.id
    WHERE t.account_id=${accountId}::uuid ${only(Prisma.sql`t.id`)} ORDER BY lower(t.name), t.id`;
}
/** Those of `ids`, in that order. One that is not this workspace's refuses all of them. */
async function ownTags(tx: TenantTransaction, accountId: string, ids: string[]): Promise<ManagedTag[]> {
  const found = new Map((await selectTags(tx, accountId, ids)).map((tag) => [tag.id, tag]));
  return ids.map((id) => {
    const tag = found.get(id);
    if (!tag) throw new TagManageError('not_found');
    return tag;
  });
}

export const listManagedTags = (tx: TenantTransaction, accountId: string): Promise<ManagedTag[]> => selectTags(tx, accountId);

/**
 * What the delete question shows: contacts, and the segments, flows, rules and sequences that name the tag. Archived ones are left
 * out. Tag ids sit in many places of these settings, so every id in the whole text is read, never a fixed list of keys that a new
 * step would miss.
 */
export async function tagUsage(tx: TenantTransaction, accountId: string, rawIds: unknown): Promise<TagUsage[]> {
  const ids = atMost(parse(idsSchema, rawIds));
  const tags = await ownTags(tx, accountId, ids);
  const uses = await tx.$queryRaw<{ tag: string; total: number; kind: TagUseKind; id: string; name: string }[]>`
    WITH places(kind, id, name, content) AS (
      SELECT 'segment', id, name, filter::text FROM segments WHERE account_id=${accountId}::uuid AND archived_at IS NULL
      UNION ALL SELECT 'flow', f.id, f.name, concat_ws(' ', f.trigger_config::text, f.extra_triggers::text,
          (SELECT string_agg(n.config::text, ' ') FROM flow_nodes n WHERE n.account_id=f.account_id AND n.flow_id=f.id),
          (SELECT concat_ws(' ', v.trigger_config::text, v.extra_triggers::text, v.nodes::text) FROM flow_versions v
            WHERE v.account_id=f.account_id AND v.id=f.published_version_id))
        FROM flows f WHERE f.account_id=${accountId}::uuid AND f.archived_at IS NULL AND f.status<>'archived'
      UNION ALL SELECT 'automation', a.id, a.name, concat_ws(' ', a.trigger_config::text,
          (SELECT string_agg(s.step_config::text, ' ') FROM automation_steps s WHERE s.account_id=a.account_id AND s.automation_id=a.id))
        FROM automations a WHERE a.account_id=${accountId}::uuid AND a.archived_at IS NULL
      UNION ALL SELECT 'inbox_rule', id, name, conditions::text FROM inbox_rules WHERE account_id=${accountId}::uuid
      UNION ALL SELECT 'routing_rule', id, name, conditions::text FROM routing_rules WHERE account_id=${accountId}::uuid
      UNION ALL SELECT 'sequence', id, name, exit_on_tag_id::text FROM sequences WHERE account_id=${accountId}::uuid AND status<>'archived'
    ), uses AS (
      SELECT DISTINCT lower(m[1]) AS tag, p.kind, p.id, p.name FROM places p,
        regexp_matches(p.content, '[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}', 'g') AS m
    ), ranked AS (
      SELECT *, count(*) OVER (PARTITION BY tag)::int AS total, row_number() OVER (PARTITION BY tag ORDER BY kind, lower(name), id) AS nr
      FROM uses WHERE tag=ANY(${ids}::text[])
    )
    SELECT tag, total, kind, id::text AS id, name FROM ranked WHERE nr<=${MAX_TAG_USES}::int ORDER BY tag, nr`;
  return tags.map((tag) => {
    const own = uses.filter((use) => use.tag === tag.id);
    return { id: tag.id, name: tag.name, contacts: tag.contacts, used_by_total: own[0]?.total ?? 0,
      used_by: own.map(({ kind, id, name }) => ({ kind, id, name })) };
  });
}

type Admin = TenantContext & { userId: string };
const audit = (tx: TenantTransaction, who: Admin, action: string, id: string, metadata: Record<string, number | boolean>) =>
  tx.$executeRaw`INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
    VALUES (${who.accountId}::uuid, ${who.userId}::uuid, ${action}, ${id}, ${JSON.stringify(metadata)}::jsonb)`;

async function changeTag(tx: TenantTransaction, who: Admin, id: string, change: TagChange): Promise<void> {
  // One new name at a time in a workspace, together with the public API's jobs that create a missing tag (api/v1/bulk-contacts.ts).
  if (change.name !== undefined)
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`api-contact-tags:${who.accountId}`}, 0))`;
  const [stored] = await tx.$queryRaw<{ name: string }[]>`SELECT name FROM tags WHERE account_id=${who.accountId}::uuid AND id=${id}::uuid FOR UPDATE`;
  if (!stored) throw new TagManageError('not_found');
  // An unchanged name is not checked: tags from before may share one, and their colour can still be changed.
  if (change.name !== undefined && change.name !== stored.name) {
    if (!change.name) throw new TagManageError('name_required');
    if (change.name.length > MAX_TAG_NAME) throw new TagManageError('name_too_long');
    const [same] = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM tags
      WHERE account_id=${who.accountId}::uuid AND id<>${id}::uuid AND lower(btrim(name))=lower(${change.name}) LIMIT 1`;
    if (same) throw new TagManageError('name_taken');
  }
  const changed = (Object.keys(change) as (keyof TagChange)[]).filter((field) => change[field] !== undefined);
  // Column names come from the schema above, never from the request.
  await tx.$executeRaw`UPDATE tags SET ${Prisma.join(changed.map((field) => Prisma.sql`${Prisma.raw(field)}=${change[field]}::text`))}
    WHERE account_id=${who.accountId}::uuid AND id=${id}::uuid`;
  await audit(tx, who, 'tags.updated', id, Object.fromEntries(changed.map((field) => [field, true])));
}

async function removeTag(tx: TenantTransaction, who: Admin, id: string): Promise<void> {
  const [{ contacts }] = await tx.$queryRaw<{ contacts: number }[]>`SELECT count(*)::int AS contacts FROM contact_tags
    WHERE account_id=${who.accountId}::uuid AND tag_id=${id}::uuid`;
  // The foreign key takes the tag off its contacts; the webhook trigger sees that the tag itself is gone and stays silent.
  if (!await tx.$executeRaw`DELETE FROM tags WHERE account_id=${who.accountId}::uuid AND id=${id}::uuid`) throw new TagManageError('not_found');
  await audit(tx, who, 'tags.deleted', id, { contacts });
}

/** { name?, color?, category?, emoji?, description? }, at least one; null or '' clears the last three. */
export async function updateTag(who: Admin, id: string, raw: unknown): Promise<ManagedTag> {
  const change = parse(changeSchema.refine(hasOne), raw);
  return withTenant(who, async (tx) => {
    await changeTag(tx, who, id.toLowerCase(), change);
    return (await ownTags(tx, who.accountId, [id.toLowerCase()]))[0];
  });
}

export const deleteTag = (who: Admin, id: string): Promise<void> => withTenant(who, (tx) => removeTag(tx, who, id.toLowerCase()));

/**
 * { ids, action }: 1 to 100 tags. An id the workspace does not have refuses the request before anything changes. After that every tag
 * has its own transaction with its own audit row, so one that fails (named in the answer) undoes nothing of the others.
 */
export async function bulkTags(who: Admin, raw: unknown): Promise<TagBulkResult> {
  const { ids, action } = parse(bulkSchema.refine((body) => body.action.type === 'delete' || hasOne({ ...body.action, type: undefined })), raw);
  const tags = await withTenant(who, (tx) => ownTags(tx, who.accountId, atMost(ids)));
  const { type, ...change } = action;
  const until = Date.now() + BULK_MS;
  const result: TagBulkResult = { done: 0, failed: [] };
  for (const { id, name } of tags) {
    try {
      if (Date.now() > until) throw Object.assign(new Error('Bulk time is up'), { code: 'TIME_UP' });
      await withTenant(who, (tx) => (type === 'delete' ? removeTag(tx, who, id) : changeTag(tx, who, id, change)));
      result.done++;
    } catch (error) {
      const gone = error instanceof TagManageError && error.code === 'not_found';
      // The code only: a database message can carry a tag's name.
      if (!gone) console.error('[tags] bulk step failed', { accountId: who.accountId, tagId: id, type, code: errorCode(error) });
      result.failed.push({ id, name, code: gone ? 'not_found' : 'failed' });
    }
  }
  return result;
}
