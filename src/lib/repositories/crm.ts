import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { getWorkerPrisma } from '@/lib/db/prisma';
import {
  ContractError,
  getResource,
  validateQuery,
} from '@/lib/data/contracts';
import type {
  QueryResult,
  QuerySpec,
  Row,
  TenantContext,
  LegacyData,
} from '@/lib/data/types';
import { closesConversations, compileMutation, compileSelect, resourceReferences } from './query';
import { CloseReasonError, requireCloseReason } from '@/lib/inbox/close-reasons';
import { closeToolsEnabled } from '@/lib/inbox/resolve-flags';
import { conversationVisibleSql, visibilityRestricted } from '@/lib/inbox/inbox-scope';
import { dataError } from '@/lib/data/errors';
import { PlanLimitError } from '@/lib/billing/entitlements';
import { requireContactRoom, requireItemRoom } from '@/lib/billing/limits';
import { contactOwnerAutoEnabled, ownerFromAssignment } from '@/lib/contacts/owner-auto';
import { CAPTION_TOO_LONG, REPLY_CAPTION_MAX } from '@/lib/inbox/quick-reply-media-flag';
import { loadPhoneMask, maskContactCards, maskMarkers, maskTemplateParams } from '@/lib/inbox/masking-apply';

export interface SqlTransaction {
  $queryRawUnsafe<T = unknown>(sql: string, ...values: unknown[]): Promise<T>;
}
export function shapeResult(
  rows: Row[],
  spec: QuerySpec,
  count?: number
): QueryResult<LegacyData> {
  if (spec.cardinality) {
    if (rows.length > 1 || (spec.cardinality === 'single' && rows.length !== 1))
      return {
        data: null,
        error: { message: 'Expected exactly one record', code: 'PGRST116' },
        count: count ?? null,
      };
    return {
      data: spec.head ? null : (rows[0] ?? null),
      error: null,
      count: count ?? null,
    };
  }
  return {
    data:
      spec.head || (spec.operation !== 'select' && !spec.returning)
        ? null
        : rows,
    error: null,
    count: count ?? null,
  };
}
export async function validateReferences(
  tx: SqlTransaction,
  spec: QuerySpec,
  context: TenantContext,
  worker = false
): Promise<void> {
  if (!spec.values) return;
  const rows = Array.isArray(spec.values) ? spec.values : [spec.values];
  for (const column of resourceReferences(spec.resource)) {
    const reference = column.reference!;
    const target = getResource(reference.table.replace(/^public\./, ''));
    if (column.name === 'account_id') continue;
    const values = [
      ...new Set(
        rows
          .map((row) => row[column.name])
          .filter((value) => value !== undefined && value !== null)
      ),
    ];
    for (const value of values) {
      // A tree insert creates parents and children in the same statement.
      // The database composite FK still enforces account and automation scope.
      if (spec.operation === 'insert' && target.table === spec.resource) {
        const pending = rows.find((row) => row[reference.column] === value);
        if (pending) {
          if (
            spec.resource === 'automation_steps' &&
            rows.some(
              (row) =>
                row[column.name] === value &&
                row.automation_id !== pending.automation_id
            )
          )
            throw new ContractError(
              'Parent step belongs to another automation',
              'RELATED_RECORD_FORBIDDEN',
              403
            );
          continue;
        }
      }
      const scope =
        target.table === 'accounts'
          ? 'id'
          : target.table === 'profiles'
            ? null
            : 'account_id';
      // A limited agent or viewer may not attach a record to a conversation they cannot see.
      const visible = target.table === 'conversations' && visibilityRestricted(context.roleFor ? context.roleFor('conversations') ?? 'viewer' : context.role)
        ? ` AND ${conversationVisibleSql('ref')}` : '';
      const text = scope
        ? `SELECT 1 FROM "${target.table}" ref WHERE ref."${reference.column}" = $1::uuid AND ref."${scope}" = $2::uuid${visible} LIMIT 1`
        : `SELECT 1 FROM profiles p JOIN account_memberships m ON m.user_id=p.user_id WHERE p."${reference.column}"=$1::uuid AND m.account_id=$2::uuid LIMIT 1`;
      const found = await tx.$queryRawUnsafe<Row[]>(
        text,
        value,
        context.accountId
      );
      if (!found.length)
        throw new ContractError(
          `Related ${column.name} is outside this tenant or does not exist`,
          'RELATED_RECORD_FORBIDDEN',
          403
        );
    }
  }
  const userFields = getResource(spec.resource).columns.filter(
    (c) =>
      c.reference?.table === 'auth.users' || c.reference?.table === 'auth_users'
  );
  for (const field of userFields)
    for (const row of rows)
      if (row[field.name] != null) {
        // Retained author/audit identity survives membership removal. Only the
        // trusted worker boundary may reuse a persisted historical author;
        // assignment/sender/recipient checks below still require membership.
        if (
          worker &&
          ['user_id', 'created_by', 'created_by_user_id'].includes(field.name)
        )
          continue;
        const found = await tx.$queryRawUnsafe<Row[]>(
          'SELECT 1 FROM account_memberships WHERE user_id=$1::uuid AND account_id=$2::uuid LIMIT 1',
          row[field.name],
          context.accountId
        );
        if (!found.length)
          throw new ContractError(
            `User ${field.name} is not a tenant member`,
            'RELATED_RECORD_FORBIDDEN',
            403
          );
      }
  // Some upstream assignment IDs and JSON configuration references had no FK.
  // Validate these deliberately rather than relying on incomplete source metadata.
  const memberFields: Record<string, string[]> = {
    conversations: ['assigned_agent_id'],
    ai_configs: ['handoff_agent_id'],
    messages: ['sender_id'],
  };
  const ensureMember = async (value: unknown, field: string) => {
    if (value == null) return;
    const found = await tx.$queryRawUnsafe<Row[]>(
      'SELECT 1 FROM account_memberships WHERE user_id=$1::uuid AND account_id=$2::uuid LIMIT 1',
      value,
      context.accountId
    );
    if (!found.length)
      throw new ContractError(
        `User ${field} is not a tenant member`,
        'RELATED_RECORD_FORBIDDEN',
        403
      );
  };
  const ensureRecord = async (
    table:
      'tags' | 'pipelines' | 'pipeline_stages' | 'custom_fields' | 'contacts',
    value: unknown,
    field: string
  ) => {
    if (value == null) return;
    const found = await tx.$queryRawUnsafe<Row[]>(
      `SELECT 1 FROM "${table}" WHERE id=$1::uuid AND account_id=$2::uuid LIMIT 1`,
      value,
      context.accountId
    );
    if (!found.length)
      throw new ContractError(
        `Related ${field} is outside this tenant or does not exist`,
        'RELATED_RECORD_FORBIDDEN',
        403
      );
  };
  for (const row of rows) {
    for (const field of memberFields[spec.resource] ?? [])
      await ensureMember(row[field], field);
    if (spec.resource === 'message_reactions' && row.actor_id) {
      if (row.actor_type === 'agent')
        await ensureMember(row.actor_id, 'actor_id');
      else if (row.actor_type === 'customer')
        await ensureRecord('contacts', row.actor_id, 'actor_id');
    }
    const configs =
      spec.resource === 'automation_steps'
        ? [row.step_config]
        : spec.resource === 'automations'
          ? [row.trigger_config]
          : spec.resource === 'flow_nodes'
            ? [row.config]
            : [];
    for (const config of configs)
      if (config && typeof config === 'object' && !Array.isArray(config)) {
        for (const [field, table] of [
          ['tag_id', 'tags'],
          ['pipeline_id', 'pipelines'],
          ['stage_id', 'pipeline_stages'],
          ['custom_field_id', 'custom_fields'],
        ] as const)
          await ensureRecord(table, config[field], field);
        for (const field of ['agent_id', 'assign_to'])
          await ensureMember(config[field], field);
        if (config.subject === 'tag')
          await ensureRecord('tags', config.subject_key, 'subject_key');
        if (
          typeof config.field === 'string' &&
          config.field.startsWith('custom:')
        )
          await ensureRecord('custom_fields', config.field.slice(7), 'field');
      }
  }
  // Preserve the pipeline/stage invariant in addition to tenant membership.
  if (spec.resource === 'deals')
    for (const row of rows)
      if (row.stage_id && row.pipeline_id) {
        const found = await tx.$queryRawUnsafe<Row[]>(
          'SELECT 1 FROM pipeline_stages WHERE id=$1::uuid AND pipeline_id=$2::uuid AND account_id=$3::uuid',
          row.stage_id,
          row.pipeline_id,
          context.accountId
        );
        if (!found.length)
          throw new ContractError('Stage is not part of the selected pipeline');
      }
}
export async function executeInTransaction(
  tx: SqlTransaction,
  input: QuerySpec,
  context: TenantContext,
  browser = false,
  worker = false
): Promise<QueryResult<LegacyData>> {
  const spec = validateQuery(input.resource, input, context, browser, worker);
  // A browser caller's numbers are masked from its live membership, never from input.
  if (browser)
    context = { ...context, maskPhones: await loadPhoneMask(tx, context) };
  // Validate caller fields first; only then add the authoritative mutation time.
  if (
    spec.values &&
    getResource(spec.resource).columns.some(
      (column) => column.name === 'updated_at'
    )
  ) {
    const updatedAt = new Date().toISOString();
    const stamp = (row: Row) => ({ ...row, updated_at: updatedAt });
    spec.values = Array.isArray(spec.values)
      ? spec.values.map(stamp)
      : stamp(spec.values);
  }
  let count: number | undefined;
  if (spec.count && spec.operation === 'select') {
    const query = compileSelect(spec, context, browser, true);
    const result = await tx.$queryRawUnsafe<{ count: number }[]>(
      query.text,
      ...query.values
    );
    count = result[0]?.count ?? 0;
  }
  if (spec.operation !== 'select')
    await validateReferences(tx, spec, context, worker);
  // A member creating contacts (the contact form, a CSV import chunk) is held
  // to the plan's contacts limit in this transaction; inbound and server paths
  // never come through the browser transport, so they are never refused.
  // Pipelines and custom fields a member adds are held to their plan limits the same way
  // (an upsert counts as an addition, so it cannot be used to slip past the limit).
  const limited = ['contacts', 'pipelines', 'custom_fields'].includes(spec.resource);
  if (browser && limited && (spec.operation === 'insert' || spec.operation === 'upsert')) {
    const rows = Array.isArray(spec.values) ? spec.values.length : spec.values ? 1 : 0;
    const ttx = tx as unknown as TenantTransaction;
    try {
      if (spec.resource === 'pipelines') await requireItemRoom(ttx, context.accountId, 'pipelines', rows);
      else if (spec.resource === 'custom_fields') await requireItemRoom(ttx, context.accountId, 'custom_fields', rows);
      else await requireContactRoom(ttx, context.accountId, rows);
    } catch (error) {
      if (error instanceof PlanLimitError) throw new ContractError(error.message, 'plan_limit', 402);
      throw error;
    }
  }
  // A04: a member's plain save that closes chats is held to a compulsory closing reason, which it cannot carry itself.
  const closing = browser && closeToolsEnabled() && closesConversations(spec);
  const query =
    spec.operation === 'select'
      ? compileSelect(
          {
            ...spec,
            limit: spec.cardinality ? Math.min(spec.limit ?? 2, 2) : spec.limit,
          },
          context,
          browser
        )
      : compileMutation(spec, context, browser, closing);
  const raw = await tx.$queryRawUnsafe<{ result: Row; id?: string }[]>(
    query.text,
    ...query.values
  );
  if (closing)
    try {
      await requireCloseReason(tx as unknown as TenantTransaction, context.accountId, raw.flatMap((row) => row.id ?? []));
    } catch (error) {
      if (error instanceof CloseReasonError) throw new ContractError('Choose a closing reason', error.code, error.status);
      throw error;
    }
  if (spec.count && spec.operation !== 'select') count = raw.length;
  // S12: a media reply's text is its caption, also when the edit does not say which kind of reply it is.
  if (spec.resource === 'quick_replies' && (spec.operation === 'update' || spec.operation === 'upsert')
    && [spec.values ?? []].flat().some((row) => typeof row.content_text === 'string' && row.content_text.length > REPLY_CAPTION_MAX)) {
    const long = await tx.$queryRawUnsafe<{ content_text: string }[]>(
      "SELECT content_text FROM quick_replies WHERE account_id=$1::uuid AND kind='media' AND octet_length(content_text) > $2::int",
      context.accountId, REPLY_CAPTION_MAX);
    if (long.some((row) => row.content_text.length > REPLY_CAPTION_MAX)) throw new ContractError(CAPTION_TOO_LONG, 'caption_too_long');
  }
  // v3.0-d: a chat assigned by hand (the inbox picker, "assign to me", taking over from the AI) may give its contact an
  // owner. Not for the worker role: flows, automations and the AI hand-off assign with it.
  if (!worker && spec.resource === 'conversations' && spec.operation === 'update' && contactOwnerAutoEnabled()) {
    const assignee = (spec.values as Row | undefined)?.assigned_agent_id;
    if (typeof assignee === 'string')
      await ownerFromAssignment(tx as unknown as TenantTransaction, context,
        raw.flatMap((row) => (typeof row.result?.id === 'string' ? [row.result.id] : [])), assignee);
  }
  // Notification titles/bodies and broadcast recipients' template variables
  // may quote a number, and contact cards hold some; a masked member reads them masked.
  const maskRow = (row: Row) => maskContactCards(maskTemplateParams(maskMarkers(row)));
  return shapeResult(
    context.maskPhones
      ? raw.map((row) => maskRow(row.result))
      : raw.map((row) => row.result),
    spec,
    count
  );
}
export async function executeQuery(
  spec: QuerySpec,
  context: TenantContext,
  browser = false,
  worker = false
): Promise<QueryResult<LegacyData>> {
  try {
    return await withTenant(
      context,
      (tx) =>
        executeInTransaction(
          tx as unknown as SqlTransaction,
          spec,
          context,
          browser,
          worker
        ),
      worker ? getWorkerPrisma() : undefined
    );
  } catch (error) {
    return { data: null, error: dataError(error) };
  }
}
