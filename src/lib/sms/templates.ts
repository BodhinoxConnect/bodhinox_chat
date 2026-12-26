// v2.3-a: the DLT senders (headers) and templates a workspace may use. Everything runs with the member's own rights: row-level security lets
// members read and only admins write. Nothing is deleted: an archived sender or template keeps the name of what was sent with it.
import { Prisma } from '@prisma/client';
import { getEntitlements, requireFeature } from '@/lib/billing/entitlements';
import { suspensionReason } from '@/lib/billing/suspension';
import { UUID_RE } from '@/lib/contacts/profile';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { dataError } from '@/lib/data/errors'
import { auditTx } from '@/lib/payments/ledger';
import { SMS_BODY_MAX, SMS_UNUSED_WARNING_DAYS } from './config';
import { smsBodyObject, smsTenant, type SmsActor } from './connection';
import { SmsRequestError } from './errors';
import { smsParts } from './parts';
import { templateMarks } from './render';
import { SMS_CATEGORIES, SMS_SENDER_USES, SMS_TAGS, type SmsCategory, type SmsErrorCode, type SmsSenderUse, type SmsTag, type SmsVariable } from './types';

export interface SmsSenderDto { id: string; header: string; use: SmsSenderUse; archived_at: string | null; created_at: string }
export interface SmsTemplateDto {
  id: string; name: string; body: string; variables: SmsVariable[]; dlt_template_id: string; category: SmsCategory; is_code: boolean;
  sender_id: string; sender_header: string; url_host: string | null; tested_at: string | null; archived_at: string | null; created_at: string;
  last_used_at: string | null;
  /** Not used (or, never used, not added) for 75 days: the operators switch it off after 90. */
  unused_warning: boolean;
  /** Length and parts of the text with its marks as they are; the real SMS depends on the values. */
  unicode: boolean; length: number; parts: number;
}
const iso = (at: Date | null) => at?.toISOString() ?? null;
const oneOf = <T extends string>(list: readonly T[], value: unknown): T => {
  if (!list.includes(value as T)) throw new SmsRequestError('invalid_request');
  return value as T;
};
export const smsId = (value: unknown): string => {
  if (typeof value !== 'string' || !UUID_RE.test(value)) throw new SmsRequestError('not_found');
  return value.toLowerCase();
};
/** The one unique index each write can hit, as its fixed code. */
async function unique<T>(code: SmsErrorCode, write: Promise<T>): Promise<T> {
  try { return await write; } catch (error) {
    if (dataError(error).code === '23505') throw new SmsRequestError(code);
    throw error;
  }
}

type SenderRow = Omit<SmsSenderDto, 'archived_at' | 'created_at'> & { archived_at: Date | null; created_at: Date };
const senders = (tx: TenantTransaction, accountId: string, id: string | null) => tx.$queryRaw<SenderRow[]>`
  SELECT id::text AS id, header, "use", archived_at, created_at FROM sms_senders
  WHERE account_id=${accountId}::uuid AND (${id}::uuid IS NULL OR id=${id}::uuid) ORDER BY archived_at IS NOT NULL, lower(header) LIMIT 500`;
const senderDto = (row: SenderRow): SmsSenderDto => ({ ...row, archived_at: iso(row.archived_at), created_at: row.created_at.toISOString() });

export async function listSmsSenders(actor: SmsActor): Promise<SmsSenderDto[]> {
  return (await withTenant(smsTenant(actor), (tx) => senders(tx, actor.accountId, null))).map(senderDto);
}

/** `header` without the operator's ending. */
export async function addSmsSender(actor: SmsActor, body: unknown): Promise<SmsSenderDto> {
  const input = smsBodyObject(body);
  const header = typeof input.header === 'string' ? input.header.trim() : '';
  if (!/^[A-Za-z0-9]{3,11}$/.test(header)) throw new SmsRequestError('invalid_request');
  const use = oneOf(SMS_SENDER_USES, input.use);
  const { accountId, userId } = actor;
  return unique('sender_exists', withTenant(smsTenant(actor), async (tx) => {
    await requireFeature(tx, accountId, 'sms');
    const [row] = await tx.$queryRaw<{ id: string }[]>`INSERT INTO sms_senders(account_id, header, "use") VALUES(${accountId}::uuid, ${header}, ${use}) RETURNING id::text AS id`;
    await auditTx(tx, accountId, userId, 'sms.sender_add', row.id, { use });
    return senderDto((await senders(tx, accountId, row.id))[0]);
  }));
}

/** Archives a sender or brings it back; one that a live template uses stays. */
export async function archiveSmsSender(actor: SmsActor, body: unknown): Promise<SmsSenderDto> {
  const input = smsBodyObject(body);
  const id = smsId(input.id);
  if (typeof input.archived !== 'boolean') throw new SmsRequestError('invalid_request');
  const archived = input.archived;
  const { accountId, userId } = actor;
  return withTenant(smsTenant(actor), async (tx) => {
    // The row lock keeps a template from being saved with this sender in between (saveTemplate takes it too).
    const [row] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM sms_senders WHERE account_id=${accountId}::uuid AND id=${id}::uuid FOR UPDATE`;
    if (!row) throw new SmsRequestError('not_found');
    if (archived) {
      const used = await tx.$queryRaw<unknown[]>`SELECT 1 FROM sms_templates WHERE account_id=${accountId}::uuid AND sender_id=${id}::uuid AND archived_at IS NULL LIMIT 1`;
      if (used.length) throw new SmsRequestError('sender_in_use');
    }
    await tx.$executeRaw`UPDATE sms_senders SET archived_at=CASE WHEN ${archived} THEN COALESCE(archived_at, now()) END WHERE account_id=${accountId}::uuid AND id=${id}::uuid`;
    await auditTx(tx, accountId, userId, archived ? 'sms.sender_archive' : 'sms.sender_restore', id, {});
    return senderDto((await senders(tx, accountId, id))[0]);
  });
}

type TemplateRow = Omit<SmsTemplateDto, 'tested_at' | 'archived_at' | 'created_at' | 'last_used_at' | 'unicode' | 'length' | 'parts' | 'unused_warning'>
  & { tested_at: Date | null; archived_at: Date | null; created_at: Date; last_used_at: Date | null };
// An agent cannot read sms_messages (row-level security), so for an agent last_used_at is null and nothing is warned about.
const templates = (tx: TenantTransaction, accountId: string, where: Prisma.Sql) => tx.$queryRaw<TemplateRow[]>(Prisma.sql`
  SELECT t.id::text AS id, t.name, t.body, t.variables, t.dlt_template_id, t.category, t.is_code, t.sender_id::text AS sender_id, s.header AS sender_header,
    t.url_host, t.tested_at, t.archived_at, t.created_at,
    (SELECT m.accepted_at FROM sms_messages m WHERE m.account_id=t.account_id AND m.template_id=t.id AND m.accepted_at IS NOT NULL
      ORDER BY m.accepted_at DESC NULLS LAST LIMIT 1) AS last_used_at
  FROM sms_templates t JOIN sms_senders s ON s.account_id=t.account_id AND s.id=t.sender_id
  WHERE t.account_id=${accountId}::uuid AND ${where} ORDER BY t.archived_at IS NOT NULL, lower(t.name), t.id LIMIT 500`);
function templateDto(row: TemplateRow, admin: boolean): SmsTemplateDto {
  const since = (row.last_used_at ?? row.created_at).getTime();
  return { ...row, ...smsParts(row.body), tested_at: iso(row.tested_at), archived_at: iso(row.archived_at), created_at: row.created_at.toISOString(),
    last_used_at: iso(row.last_used_at), unused_warning: admin && !row.archived_at && Date.now() - since > SMS_UNUSED_WARNING_DAYS * 86_400_000 };
}
const isAdmin = (actor: SmsActor) => actor.role === 'owner' || actor.role === 'admin';

/** Live templates; an admin also gets the archived ones. */
export async function listSmsTemplates(actor: SmsActor): Promise<SmsTemplateDto[]> {
  const rows = await withTenant(smsTenant(actor), (tx) => templates(tx, actor.accountId, isAdmin(actor) ? Prisma.sql`true` : Prisma.sql`t.archived_at IS NULL`));
  return rows.map((row) => templateDto(row, isAdmin(actor)));
}

interface TemplateInput { name: string; body: string; variables: SmsVariable[]; dltId: string; category: SmsCategory; isCode: boolean; senderId: string; urlHost: string | null }

export function parseSmsTemplate(raw: unknown): TemplateInput {
  const input = smsBodyObject(raw);
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  const body = typeof input.body === 'string' ? input.body.replace(/\r\n/g, '\n').trim() : '';
  const dltId = typeof input.dlt_template_id === 'string' ? input.dlt_template_id.trim() : '';
  if (!name || name.length > 100 || !/^[0-9]{10,25}$/.test(dltId)) throw new SmsRequestError('invalid_request');
  const marks = body && body.length <= SMS_BODY_MAX && !body.includes('\0') ? templateMarks(body) : null;
  if (!marks) throw new SmsRequestError('invalid_body');
  if (!Array.isArray(input.variables) || input.variables.length > 10 || input.variables.length !== marks.length) throw new SmsRequestError('variables_mismatch');
  const variables = input.variables.map((entry: unknown, i): SmsVariable => {
    const v = smsBodyObject(entry);
    const label = typeof v.name === 'string' ? v.name.trim() : '';
    // The two joiners are part of the spelling in several Indian languages.
    if (!/^[\u200c\u200d\p{L}\p{M}\p{N}_ -]{1,40}$/u.test(label)) throw new SmsRequestError('invalid_request');
    const tag: SmsTag = oneOf(SMS_TAGS, v.tag);
    // The tag in the approved text wins; an older {#var#} takes the tag the admin names.
    if (marks[i] !== 'var' && marks[i] !== tag) throw new SmsRequestError('variables_mismatch', label);
    return { name: label, tag };
  });
  if (new Set(variables.map((v) => v.name)).size !== variables.length) throw new SmsRequestError('variables_mismatch');
  const urlHost = typeof input.url_host === 'string' && input.url_host.trim() ? input.url_host.trim().toLowerCase() : null;
  if (urlHost && !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(urlHost)) throw new SmsRequestError('invalid_request');
  if (!urlHost && variables.some((v) => v.tag === 'url' || v.tag === 'urlott')) throw new SmsRequestError('url_host_required');
  const category = oneOf(SMS_CATEGORIES, input.category);
  if (input.is_code !== undefined && typeof input.is_code !== 'boolean') throw new SmsRequestError('invalid_request');
  if (input.is_code && category === 'promotional') throw new SmsRequestError('invalid_request');
  return { name, body, variables, dltId, category, isCode: input.is_code === true, senderId: smsId(input.sender_id), urlHost };
}

/** Adds a template (`id` null) or changes one. A changed text has to be tested again. */
export async function saveSmsTemplate(actor: SmsActor, id: string | null, body: unknown): Promise<SmsTemplateDto> {
  const input = parseSmsTemplate(body);
  const { accountId, userId } = actor;
  return unique('template_exists', withTenant(smsTenant(actor), async (tx) => {
    await requireFeature(tx, accountId, 'sms');
    const [sender] = await tx.$queryRaw<{ use: SmsSenderUse }[]>`SELECT "use" FROM sms_senders
      WHERE account_id=${accountId}::uuid AND id=${input.senderId}::uuid AND archived_at IS NULL FOR UPDATE`;
    if (!sender) throw new SmsRequestError('sender_unknown');
    if ((sender.use === 'promotional') !== (input.category === 'promotional')) throw new SmsRequestError('sender_wrong_use');
    const variables = JSON.stringify(input.variables);
    const [row] = id ? await tx.$queryRaw<{ id: string }[]>`UPDATE sms_templates SET name=${input.name},
        tested_at=CASE WHEN body=${input.body} AND dlt_template_id=${input.dltId} AND sender_id=${input.senderId}::uuid THEN tested_at END, body=${input.body},
        variables=${variables}::jsonb, dlt_template_id=${input.dltId}, category=${input.category}, is_code=${input.isCode}, sender_id=${input.senderId}::uuid, url_host=${input.urlHost}
        WHERE account_id=${accountId}::uuid AND id=${id}::uuid AND archived_at IS NULL RETURNING id::text AS id`
      : await tx.$queryRaw<{ id: string }[]>`INSERT INTO sms_templates(account_id, name, body, variables, dlt_template_id, category, is_code, sender_id, url_host)
        VALUES(${accountId}::uuid, ${input.name}, ${input.body}, ${variables}::jsonb, ${input.dltId}, ${input.category}, ${input.isCode}, ${input.senderId}::uuid, ${input.urlHost})
        RETURNING id::text AS id`;
    if (!row) throw new SmsRequestError('not_found');
    await auditTx(tx, accountId, userId, id ? 'sms.template_update' : 'sms.template_add', row.id, { category: input.category });
    return templateDto((await templates(tx, accountId, Prisma.sql`t.id=${row.id}::uuid`))[0], true);
  }));
}

/**
 * v2.3-c: the variable that takes the code when this template can carry a buyer's one-time code, else null: marked as a code template, live, tested as it
 * is now, and with that one variable.
 */
export async function smsCodeVariable(tx: TenantTransaction, accountId: string, templateId: string): Promise<string | null> {
  const [row] = await tx.$queryRaw<{ variables: SmsVariable[] }[]>`SELECT variables FROM sms_templates WHERE account_id=${accountId}::uuid AND id=${templateId}::uuid
    AND is_code AND category<>'promotional' AND archived_at IS NULL AND tested_at IS NOT NULL`;
  return codeVariableOf(row?.variables);
}
/** The same, and only while the workspace can send SMS now: a connection whose key works, SMS in the plan, not paused. Its limits are asked at the send. */
export async function readySmsCodeVariable(tx: TenantTransaction, accountId: string, templateId: string): Promise<string | null> {
  const [connection] = await tx.$queryRaw<{ status: string }[]>`SELECT status FROM sms_connections WHERE account_id=${accountId}::uuid`;
  if (connection?.status !== 'active' || !(await getEntitlements(tx, accountId)).features.sms || (await suspensionReason(tx, accountId))) return null;
  return smsCodeVariable(tx, accountId, templateId);
}
const codeVariableOf = (variables: SmsVariable[] | undefined): string | null =>
  (variables?.length === 1 && ['numeric', 'alphanumeric'].includes(variables[0].tag) ? variables[0].name : null);
/** The templates smsCodeVariable accepts, for the shop's picker: at most 100, the `chosen` one always among them. */
export async function listSmsCodeTemplates(tx: TenantTransaction, accountId: string, chosen: string | null): Promise<{ id: string; name: string; header: string }[]> {
  const rows = await tx.$queryRaw<{ id: string; name: string; header: string; variables: SmsVariable[] }[]>`
    SELECT x.* FROM (SELECT t.id::text AS id, t.name, s.header, t.variables FROM sms_templates t JOIN sms_senders s ON s.account_id=t.account_id AND s.id=t.sender_id
    WHERE t.account_id=${accountId}::uuid AND t.is_code AND t.category<>'promotional' AND t.archived_at IS NULL AND t.tested_at IS NOT NULL
      ORDER BY (t.id = ${chosen}::uuid) IS TRUE DESC, lower(t.name), t.id LIMIT 100) x ORDER BY lower(x.name), x.id`;
  return rows.filter((row) => codeVariableOf(row.variables)).map(({ id, name, header }) => ({ id, name, header }));
}

/** Archives a template for good (add it again to use it again): nothing is sent with it from now on. */
export async function archiveSmsTemplate(actor: SmsActor, id: string): Promise<void> {
  const { accountId, userId } = actor;
  await withTenant(smsTenant(actor), async (tx) => {
    const [row] = await tx.$queryRaw<{ id: string; fresh: boolean }[]>`SELECT id::text AS id, archived_at IS NULL AS fresh FROM sms_templates
      WHERE account_id=${accountId}::uuid AND id=${id}::uuid FOR UPDATE`;
    if (!row) throw new SmsRequestError('not_found');
    if (!row.fresh) return;
    await tx.$executeRaw`UPDATE sms_templates SET archived_at=now() WHERE account_id=${accountId}::uuid AND id=${id}::uuid`;
    await auditTx(tx, accountId, userId, 'sms.template_archive', id, {});
  });
}
