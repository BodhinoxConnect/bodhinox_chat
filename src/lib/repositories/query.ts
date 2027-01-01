import { Prisma } from '@prisma/client';
import { DISCOUNT_CODE_MARK } from '@/lib/flows/discount-code-vars';
import {
  columnFor,
  ContractError,
  getResource,
  resources,
  validateFilter,
  jsonTextFilter,
  type Column,
  type Resource,
} from '@/lib/data/contracts';
import type { Filter, QuerySpec, TenantContext } from '@/lib/data/types';
import { notHolding } from '@/lib/inbox/holding-mark';
import {
  classifyMaskedPhoneSearch,
  isMaskedContactField,
  mayQuoteNumbers,
  PHONE_MASK_MARKER,
  PHONE_MASKED_MESSAGE,
  phoneSuffixPattern,
  TEXT_MASK_MARKER,
} from '@/lib/inbox/masking-apply';
import { campaignIdUsableSql, channelUsableSql } from '@/lib/analytics/usable-channels';
import { conversationIdVisibleSql, conversationVisibleSql, OWN_CHATS_SETTING_SQL, visibilityRestricted } from '@/lib/inbox/inbox-scope';
import { hideMessagesEnabled } from '@/lib/inbox/hidden-message';
import { templateOrganiseEnabled } from '@/lib/whatsapp/template-organise-flag';
import { templateVisibleSql } from '@/lib/whatsapp/template-visibility';

export interface CompiledQuery {
  text: string;
  values: unknown[];
}
interface Relation {
  target: Resource;
  sourceField: string;
  targetField: string;
  many: boolean;
}
interface Projection {
  field?: string;
  alias?: string;
  relation?: string;
  inner?: boolean;
  children?: Projection[];
}
const identifier = (value: string) => {
  if (!/^[a-z_][a-z0-9_]*$/i.test(value))
    throw new ContractError('Invalid identifier');
  return `"${value}"`;
};
function split(value: string): string[] {
  const out: string[] = [];
  let depth = 0,
    start = 0;
  for (let i = 0; i < value.length; i++) {
    if (value[i] === '(') depth++;
    if (value[i] === ')') depth--;
    if (depth < 0 || depth > 6) throw new ContractError('Invalid nested query');
    if (value[i] === ',' && depth === 0) {
      out.push(value.slice(start, i).trim());
      start = i + 1;
    }
  }
  if (depth !== 0) throw new ContractError('Unbalanced query');
  out.push(value.slice(start).trim());
  return out;
}
function projections(value: string): Projection[] {
  return split(value).map((token) => {
    const nested = token.indexOf('(');
    if (nested < 0) return { field: token };
    if (!token.endsWith(')'))
      throw new ContractError('Invalid relation projection');
    const head = token.slice(0, nested);
    const colon = head.indexOf(':');
    const alias = colon < 0 ? undefined : head.slice(0, colon);
    if (alias) identifier(alias);
    const relationship = colon < 0 ? head : head.slice(colon + 1);
    const [relation, ...modifiers] = relationship.split('!');
    identifier(relation);
    return {
      alias,
      relation,
      inner: modifiers.includes('inner'),
      children: projections(token.slice(nested + 1, -1)),
    };
  });
}
function relation(source: Resource, targetName: string): Relation {
  const target = getResource(targetName);
  const preferred: Record<string, string> = {
    'deals:profiles': 'assigned_to',
    'deals:pipeline_stages': 'stage_id',
    'conversations:profiles': 'assigned_agent_id',
    'contact_notes:profiles': 'user_id',
    'automation_logs:contacts': 'contact_id',
  };
  const choice = preferred[`${source.table}:${targetName}`];
  const forward = source.columns.filter(
    (c) =>
      c.reference?.table.replace(/^public\./, '') === targetName ||
      c.name === choice
  );
  const field = choice
    ? forward.find((c) => c.name === choice)
    : forward.length === 1
      ? forward[0]
      : undefined;
  if (field)
    return {
      target,
      sourceField: field.name,
      targetField:
        field.reference?.column ??
        (targetName === 'profiles' && field.name === 'user_id'
          ? 'user_id'
          : 'id'),
      many: false,
    };
  const backward = target.columns.filter(
    (c) => c.reference?.table.replace(/^public\./, '') === source.table
  );
  if (backward.length === 1)
    return {
      target,
      sourceField: backward[0].reference!.column,
      targetField: backward[0].name,
      many: true,
    };
  throw new ContractError(
    `Unsupported relationship ${source.table} -> ${targetName}`,
    'UNSUPPORTED_QUERY'
  );
}
const conflicts: Record<string, string[]> = {
  contact_tags: ['contact_id,tag_id'],
  contact_custom_values: ['contact_id,custom_field_id'],
  messages: ['conversation_id,message_id'],
  message_reactions: ['message_id,actor_type,actor_id'],
  message_templates: ['account_id,name,language'],
  member_presence: ['user_id'],
};
class Compiler {
  values: unknown[] = [];
  nextAlias = 0;
  constructor(
    readonly context: TenantContext,
    readonly browser: boolean
  ) {}
  /** Whether this field is a contact number hidden from the caller (context.maskPhones). */
  masked(resource: Resource, name: string): boolean {
    return (
      this.context.maskPhones === true &&
      resource.table === 'contacts' &&
      isMaskedContactField(name)
    );
  }
  /** Whether this column can quote a number hidden from the caller. Numbers in it are masked when read; filters and sorting are closed. */
  quotesMasked(resource: Resource, name: string): boolean {
    return (
      this.context.maskPhones === true && mayQuoteNumbers(resource.table, name)
    );
  }
  parameter(value: unknown, column?: Column): string {
    // null is SQL NULL for every column; stringifying it would store a jsonb 'null' that fails IS NULL checks.
    const index = this.values.push(
      value === null
        ? null
        : column?.type.toLowerCase().includes('json')
        ? JSON.stringify(value)
        : Array.isArray(value)
          ? JSON.stringify(value)
          : value
    );
    const type = column?.type.toLowerCase();
    if (Array.isArray(value) && type?.endsWith('[]')) {
      const element = type.includes('uuid')
        ? 'uuid'
        : type.includes('jsonb')
          ? 'jsonb'
          : 'text';
      return `ARRAY(SELECT ${element === 'jsonb' ? 'value' : `value::${element}`} FROM ${element === 'jsonb' ? 'jsonb_array_elements' : 'jsonb_array_elements_text'}($${index}::jsonb))`;
    }
    const cast = type?.includes('json')
      ? 'jsonb'
      : type?.includes('uuid')
        ? 'uuid'
        : type?.includes('timestamp') || type === 'timestamptz'
          ? 'timestamptz'
          : type === 'date'
            ? 'date'
            : type?.includes('bool')
              ? 'boolean'
              : type?.includes('int')
                ? 'bigint'
                : type && /^(numeric|decimal|real|double)/.test(type)
                  ? 'numeric'
                  : type?.startsWith('vector(')
                    ? 'vector'
                    : undefined;
    return `$${index}${cast ? `::${cast}` : ''}`;
  }
  /** The caller's role for this table; a table their custom role has no access to refuses the whole query. */
  role(resource: Resource): TenantContext['role'] {
    if (!this.context.roleFor) return this.context.role;
    const role = this.context.roleFor(resource.table);
    if (!role) throw new ContractError('Your role has no access to this data', 'FORBIDDEN', 403);
    return role;
  }
  /** Whether this browser caller's channel list may limit them; the chats level of a custom role (v3.2-a) decides. */
  limited(role: TenantContext['role']): boolean {
    return this.browser && visibilityRestricted(this.context.roleFor ? this.context.roleFor('conversations') ?? 'viewer' : role);
  }
  /** Prisma SQL as text, its values as parameters of this query. */
  embed(sql: Prisma.Sql): string {
    return sql.strings.reduce((text, part, i) => `${text}${this.parameter(sql.values[i - 1])}${part}`);
  }
  /** Every table of a query, nested ones too, passes here. */
  scope(resource: Resource, alias: string): string {
    const role = this.role(resource);
    if (resource.table === 'accounts')
      return `${alias}."id" = ${this.parameter(this.context.accountId, { name: 'id', type: 'UUID' })}`;
    if (resource.table === 'profiles')
      return `EXISTS (SELECT 1 FROM account_memberships membership WHERE membership.user_id = ${alias}.user_id AND membership.account_id = ${this.parameter(this.context.accountId, { name: 'account_id', type: 'UUID' })})`;
    columnFor(resource, 'account_id');
    const tenant = `${alias}."account_id" = ${this.parameter(this.context.accountId, { name: 'account_id', type: 'UUID' })}`;
    // Stage 5 agent visibility (src/lib/inbox/inbox-scope.ts): an agent or viewer
    // under 'assigned_or_team' or 'assigned' (v3.2-b), or limited to some channels (per-channel
    // team access), reads and changes only the conversations (and their reactions and
    // messages) they may see. Other roles get exactly the query they always had.
    // v2.4-j: while HIDE_MESSAGE_ENABLED is on, agents and viewers never get a message hidden from the team.
    // Off: exactly the query main ran (no hidden_at filter), so hidden messages show again.
    // Which chats a row may quote is decided by the chats level of a custom role (v3.2-a), for flow runs too.
    const chatRole = this.context.roleFor ? this.context.roleFor('conversations') ?? 'viewer' : role;
    if (visibilityRestricted(chatRole)) {
      if (resource.table === 'conversations') return `${tenant} AND ${conversationVisibleSql(alias)}`;
      if (resource.table === 'messages')
        return `${tenant} AND ${hideMessagesEnabled() ? `${alias}.hidden_at IS NULL AND ` : ''}${conversationIdVisibleSql(`${alias}.conversation_id`)}`;
      if (resource.table === 'message_reactions')
        return `${tenant} AND ${conversationIdVisibleSql(`${alias}.conversation_id`)}`;
      // A flow run's variables and its events' payloads quote the conversation.
      if (resource.table === 'flow_runs')
        return `${tenant} AND (${alias}.conversation_id IS NULL OR ${conversationIdVisibleSql(`${alias}.conversation_id`)})`;
      if (resource.table === 'flow_run_events')
        return `${tenant} AND EXISTS (SELECT 1 FROM flow_runs scope_run WHERE scope_run.account_id = ${alias}.account_id AND scope_run.id = ${alias}.flow_run_id
          AND (scope_run.conversation_id IS NULL OR ${conversationIdVisibleSql('scope_run.conversation_id')}))`;
    }
    // A campaign and its people: the same campaigns as in the reports (lib/analytics/usable-channels).
    if (this.limited(role) && ['broadcasts', 'broadcast_recipients'].includes(resource.table))
      return `${tenant} AND ${this.embed(campaignIdUsableSql(this.context.accountId, Prisma.raw(`${alias}.${resource.table === 'broadcasts' ? 'id' : 'broadcast_id'}`)))}`;
    // A waiting automation keeps what the customer wrote in its context, as message_text or as answers in vars; one that
    // began in a chat names it. Not shown to a custom role without Manage in chats (v3.2-a), nor to agents and viewers
    // while they see only their own chats (v3.2-b).
    if (visibilityRestricted(chatRole) && resource.table === 'automation_pending_executions')
      return `${tenant} AND (${this.context.roleFor ? '' : `NOT ${OWN_CHATS_SETTING_SQL} OR `}(${alias}.context->>'message_text' IS NULL AND ${alias}.context->>'conversation_id' IS NULL))`;
    // v3.1-d: a member's own screens leave out archived templates, those being deleted and those limited to other teams.
    // Server code (flows, sequences, campaigns, the worker) still finds them all. Off: exactly the query main ran.
    if (this.browser && resource.table === 'message_templates' && templateOrganiseEnabled())
      return `${tenant} AND ${templateVisibleSql(alias, visibilityRestricted(role))}`;
    return tenant;
  }
  field(resource: Resource, alias: string, name: string): string {
    columnFor(resource, name);
    if (this.browser && !resource.read.includes(name))
      throw new ContractError('Unavailable projection field');
    if (resource.table === 'conversations' && name === 'last_customer_message_at')
      return `(SELECT MAX(session_message.created_at) FROM messages session_message WHERE session_message.account_id = ${alias}.account_id AND session_message.conversation_id = ${alias}.id AND session_message.sender_type = 'customer')`;
    if (resource.table === 'conversations' && name === 'last_reply_at')
      return `(SELECT MAX(reply_message.created_at) FROM messages reply_message WHERE reply_message.account_id = ${alias}.account_id AND reply_message.conversation_id = ${alias}.id AND reply_message.sender_type IN ('agent','bot') AND reply_message.status IN ('sent','delivered','read') AND reply_message.content_type NOT IN ('template','system') AND ${notHolding('reply_message')})`;
    if (resource.table === 'profiles' && name === 'account_role')
      return `(SELECT role FROM account_memberships membership WHERE membership.user_id = ${alias}.user_id AND membership.account_id = ${this.parameter(this.context.accountId, { name: 'account_id', type: 'UUID' })})`;
    if (resource.table === 'profiles' && name === 'account_id')
      return this.parameter(this.context.accountId, {
        name: 'account_id',
        type: 'UUID',
      });
    if (
      resource.table === 'profiles' &&
      name === 'email' &&
      ['agent', 'viewer'].includes(this.role(resource) ?? 'viewer')
    )
      return `CASE WHEN ${alias}.user_id = ${this.parameter(this.context.userId ?? null, { name: 'user_id', type: 'UUID' })} THEN ${alias}.email ELSE NULL END`;
    // A number's quality and limit are for members who may use it, as in GET /api/whatsapp/numbers.
    if (resource.table === 'whatsapp_config' && ['quality_rating', 'messaging_limit_tier'].includes(name) && this.limited(this.role(resource)))
      return `CASE WHEN ${this.embed(channelUsableSql(this.context.accountId, 'whatsapp', Prisma.raw(`${alias}.id`)))} THEN ${alias}.${identifier(name)} END`;
    // Backlog 341: the engine's marks of the discount codes a run made stay on the server.
    if (this.browser && resource.table === 'flow_runs' && name === 'vars')
      return `(SELECT COALESCE(jsonb_object_agg(v.key, v.value), '{}'::jsonb) FROM jsonb_each(CASE WHEN jsonb_typeof(${alias}.vars) = 'object' THEN ${alias}.vars ELSE '{}'::jsonb END) v WHERE NOT starts_with(v.key, '${DISCOUNT_CODE_MARK}'))`;
    return `${alias}.${identifier(name)}`;
  }
  projection(resource: Resource, alias: string, nodes: Projection[]): string {
    const entries: string[] = [];
    for (const node of nodes) {
      if (node.field) {
        const fields =
          node.field === '*'
            ? this.browser
              ? resource.read
              : resource.columns.map((c) => c.name)
            : [node.field];
        for (const field of fields) {
          identifier(field);
          const value = `to_jsonb(${this.field(resource, alias, field)})`;
          // Masked numbers leave SQL wrapped; crm.ts formats them with maskMarkers.
          const marker = this.masked(resource, field)
            ? PHONE_MASK_MARKER
            : resource.table === 'notifications' && this.quotesMasked(resource, field)
              ? TEXT_MASK_MARKER
              : null;
          entries.push(
            marker
              ? `'${field}', jsonb_build_object('${marker}', ${value})`
              : `'${field}', ${value}`
          );
        }
      } else {
        const link = relation(resource, node.relation!);
        if (this.browser && !link.target.browser)
          throw new ContractError('Unavailable nested resource');
        const related = `r${++this.nextAlias}`;
        const object = this.projection(link.target, related, node.children!);
        const where = `${related}.${identifier(link.targetField)} = ${alias}.${identifier(link.sourceField)} AND ${this.scope(link.target, related)}`;
        const nested = link.many
          ? `COALESCE((SELECT jsonb_agg(${object}) FROM ${identifier(link.target.table)} ${related} WHERE ${where}), '[]'::jsonb)`
          : `(SELECT ${object} FROM ${identifier(link.target.table)} ${related} WHERE ${where} LIMIT 1)`;
        entries.push(`'${node.alias ?? node.relation}', ${nested}`);
      }
    }
    // PostgreSQL functions have a 100-argument limit; merge objects in bounded groups.
    const parts = [];
    for (let i = 0; i < entries.length; i += 40)
      parts.push(`jsonb_build_object(${entries.slice(i, i + 40).join(', ')})`);
    return parts.join(' || ') || `'{}'::jsonb`;
  }
  filter(resource: Resource, alias: string, filter: Filter): string {
    validateFilter(resource, filter, this.context, this.browser);
    if (filter.field.includes('.')) {
      const [table, field] = filter.field.split('.');
      const link = relation(resource, table);
      const related = `r${++this.nextAlias}`;
      return `EXISTS (SELECT 1 FROM ${identifier(link.target.table)} ${related} WHERE ${related}.${identifier(link.targetField)} = ${alias}.${identifier(link.sourceField)} AND ${this.scope(link.target, related)} AND ${this.filter(link.target, related, { ...filter, field })})`;
    }
    const json = jsonTextFilter(resource, filter.field);
    // Only "is null" says nothing about a number inside.
    if (
      this.quotesMasked(resource, json?.column.name ?? filter.field) &&
      !(filter.value === null && ['is', 'eq', 'neq'].includes(filter.op))
    )
      return 'FALSE';
    const column = json
      ? { name: json.column.name, type: 'text' }
      : columnFor(resource, filter.field);
    const field = json
      ? `(${this.field(resource, alias, json.column.name)} ->> ${this.parameter(json.key)})`
      : this.field(resource, alias, filter.field);
    if (
      !json &&
      this.masked(resource, filter.field) &&
      filter.op !== 'is' &&
      !(filter.value === null && ['eq', 'neq'].includes(filter.op))
    ) {
      // A masked member may search a number only by its last digits. Any
      // other comparison matches nothing, so it cannot confirm a number.
      if (!['ilike', 'like'].includes(filter.op) || typeof filter.value !== 'string')
        return 'FALSE';
      const search = classifyMaskedPhoneSearch(filter.value);
      if (search.kind === 'deny') return 'FALSE';
      if (search.kind === 'suffix')
        return `regexp_replace(COALESCE(${field},''),'[^0-9]','','g') LIKE ${this.parameter(phoneSuffixPattern(search.digits))}`;
    }
    if (filter.op === 'is')
      return `${field} IS ${filter.value === null ? 'NULL' : filter.value ? 'TRUE' : 'FALSE'}`;
    if (filter.value === null && ['eq', 'neq'].includes(filter.op))
      return `${field} IS ${filter.op === 'neq' ? 'NOT ' : ''}NULL`;
    if (filter.op === 'in') {
      const values = filter.value as unknown[];
      return values.length
        ? `${field} IN (${values.map((v) => this.parameter(v, column)).join(',')})`
        : 'FALSE';
    }
    const operators = {
      eq: '=',
      neq: '<>',
      gt: '>',
      gte: '>=',
      lt: '<',
      lte: '<=',
      ilike: 'ILIKE',
      like: 'LIKE',
      contains: '@>',
    };
    const value =
      ['ilike', 'like'].includes(filter.op) && typeof filter.value === 'string'
        ? filter.value.replaceAll('*', '%')
        : filter.value;
    return `${field} ${operators[filter.op as keyof typeof operators]} ${this.parameter(value, column)}`;
  }
  expression(
    resource: Resource,
    alias: string,
    input: string,
    depth = 0
  ): string {
    if (depth > 5) throw new ContractError('Filter nesting too deep');
    return `(${split(input)
      .map((token) => {
        if (token.startsWith('and(') && token.endsWith(')'))
          return `(${split(token.slice(4, -1))
            .map((part) => this.expression(resource, alias, part, depth + 1))
            .join(' AND ')})`;
        const match =
          /^([a-z_][a-z0-9_]*)\.(eq|neq|gt|gte|lt|lte|is|ilike|like)\.(.*)$/i.exec(
            token
          );
        if (!match)
          throw new ContractError(
            'Unsupported OR expression',
            'UNSUPPORTED_QUERY'
          );
        let value: unknown = match[3];
        if (match[2] === 'is')
          value =
            value === 'null'
              ? null
              : value === 'true'
                ? true
                : value === 'false'
                  ? false
                  : value;
        return this.filter(resource, alias, {
          field: match[1],
          op: match[2] as Filter['op'],
          value,
        });
      })
      .join(' OR ')})`;
  }
  conditions(resource: Resource, alias: string, spec: QuerySpec): string {
    const conditions = [
      this.scope(resource, alias),
      ...spec.filters.map((f) => this.filter(resource, alias, f)),
      ...(spec.or ?? []).map((s) => this.expression(resource, alias, s)),
    ];
    if (resource.table === 'notifications' && this.context.userId)
      conditions.push(
        `${alias}.user_id = ${this.parameter(this.context.userId, { name: 'user_id', type: 'UUID' })}`
      );
    for (const node of projections(spec.projection ?? '*'))
      if (node.inner) {
        const link = relation(resource, node.relation!);
        const related = `r${++this.nextAlias}`;
        conditions.push(
          `EXISTS (SELECT 1 FROM ${identifier(link.target.table)} ${related} WHERE ${related}.${identifier(link.targetField)} = ${alias}.${identifier(link.sourceField)} AND ${this.scope(link.target, related)})`
        );
      }
    return conditions.join(' AND ');
  }
}
export function compileSelect(
  spec: QuerySpec,
  context: TenantContext,
  browser = false,
  count = false
): CompiledQuery {
  const c = new Compiler(context, browser);
  const resource = getResource(spec.resource, browser);
  const object = count
    ? 'COUNT(*)::int AS count'
    : `${c.projection(resource, 't', projections(spec.projection ?? '*'))} AS result`;
  let text = `SELECT ${object} FROM ${identifier(resource.table)} t WHERE ${c.conditions(resource, 't', spec)}`;
  if (!count) {
    if (spec.orders?.some((o) => c.masked(resource, o.field) || c.quotesMasked(resource, o.field)))
      throw new ContractError(PHONE_MASKED_MESSAGE, 'PHONE_MASKED', 403);
    if (spec.orders?.length)
      text += ` ORDER BY ${spec.orders.map((o) => `${c.field(resource, 't', o.field)} ${o.ascending ? 'ASC' : 'DESC'}${o.nullsFirst === undefined ? '' : o.nullsFirst ? ' NULLS FIRST' : ' NULLS LAST'}`).join(',')}`;
    text += ` LIMIT ${c.parameter(spec.limit ?? 1000)} OFFSET ${c.parameter(spec.offset ?? 0)}`;
  }
  return { text, values: c.values };
}
export function compileMutation(
  spec: QuerySpec,
  context: TenantContext,
  browser = false,
  /** Also selects each changed row's id beside its result, for a check that follows the write. */
  withIds = false
): CompiledQuery {
  const c = new Compiler(context, browser);
  const resource = getResource(spec.resource, browser);
  // A masked member sees only the masked form of a number: saving it back would
  // overwrite the real one, and writing candidate numbers would let the unique
  // index on (account_id, phone_normalized) confirm a hidden number.
  if (
    spec.operation !== 'delete' &&
    spec.values &&
    (Array.isArray(spec.values) ? spec.values : [spec.values]).some((row) =>
      Object.keys(row).some((key) => c.masked(resource, key))
    )
  )
    throw new ContractError(PHONE_MASKED_MESSAGE, 'PHONE_MASKED', 403);
  let statement: string;
  if (spec.operation === 'delete')
    statement = `DELETE FROM ${identifier(resource.table)} t WHERE ${c.conditions(resource, 't', spec)} RETURNING *`;
  else if (spec.operation === 'update') {
    const row = spec.values as Record<string, unknown>;
    statement = `UPDATE ${identifier(resource.table)} t SET ${Object.entries(
      row
    )
      .filter(([key]) => key !== 'account_id')
      .map(
        ([key, value]) =>
          `${identifier(key)} = ${c.parameter(value, columnFor(resource, key))}`
      )
      .join(',')} WHERE ${c.conditions(resource, 't', spec)} RETURNING *`;
  } else {
    const rows = (
      Array.isArray(spec.values) ? spec.values : [spec.values!]
    ).map((row) => ({
      ...row,
      ...(resource.columns.some((c) => c.name === 'account_id')
        ? { account_id: context.accountId }
        : {}),
      ...(resource.columns.some((c) => c.name === 'user_id') &&
      context.userId &&
      !row.user_id
        ? { user_id: context.userId }
        : {}),
    }));
    const keys = [...new Set(rows.flatMap((row) => Object.keys(row)))];
    keys.forEach((key) => columnFor(resource, key));
    statement = `INSERT INTO ${identifier(resource.table)} AS t (${keys.map(identifier).join(',')}) VALUES ${rows.map((row) => `(${keys.map((key) => (Object.hasOwn(row, key) ? c.parameter(row[key], columnFor(resource, key)) : 'DEFAULT')).join(',')})`).join(',')}`;
    if (spec.operation === 'upsert') {
      const conflict = (spec.onConflict ?? 'id')
        .split(',')
        .map((k) => k.trim());
      conflict.forEach((key) => columnFor(resource, key));
      // Upserting on a number would return the existing contact it belongs to.
      if (conflict.some((key) => c.masked(resource, key)))
        throw new ContractError(PHONE_MASKED_MESSAGE, 'PHONE_MASKED', 403);
      if (
        conflict.join(',') !== 'id' &&
        !conflict.includes('account_id') &&
        !(conflicts[resource.table] ?? []).includes(conflict.join(','))
      )
        throw new ContractError('Unsupported conflict key');
      const updates = keys.filter(
        (key) => !conflict.includes(key) && key !== 'account_id' && key !== 'id'
      );
      // The existing row is updated (and returned) only when the caller could update it directly:
      // the same scope as UPDATE (tenant, agent visibility, per-channel access); otherwise nothing.
      statement += ` ON CONFLICT (${conflict.map(identifier).join(',')}) ${spec.ignoreDuplicates || !updates.length ? 'DO NOTHING' : `DO UPDATE SET ${updates.map((key) => `${identifier(key)} = EXCLUDED.${identifier(key)}`).join(',')} WHERE ${c.scope(resource, 't')}`}`;
    }
    statement += ' RETURNING *';
  }
  const text = `WITH changed AS (${statement}) SELECT ${c.projection(resource, 't', projections(spec.projection ?? '*'))} AS result${withIds ? ', t.id::text AS id' : ''} FROM changed t`;
  return { text, values: c.values };
}
/** Whether a write of the data client closes chats (A04): a plain save of `status`, also as an insert or an upsert. */
export function closesConversations(spec: QuerySpec): boolean {
  if (spec.resource !== 'conversations' || !spec.values) return false;
  return (Array.isArray(spec.values) ? spec.values : [spec.values]).some((row) => row.status === 'closed');
}
export function resourceReferences(name: string) {
  return getResource(name).columns.filter(
    (c) =>
      c.reference &&
      Object.hasOwn(resources, c.reference.table.replace(/^public\./, ''))
  );
}
