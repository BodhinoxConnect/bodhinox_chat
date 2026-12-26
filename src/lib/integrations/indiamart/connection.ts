// ie-g: a workspace's IndiaMART connection: connect by Pull API key, the auto-reply rule, disconnect, and what the settings card shows.
//
// The key is stored encrypted in indiamart_connections.credentials_enc, which (with key_fingerprint) the app role cannot read; the app role
// writes neither table. Every change therefore runs on the worker client after the route has checked the live session and the admin role,
// and every statement names the workspace besides row-level security. The key is never returned, never logged and never shown again.
import { z } from 'zod';
import { automationTemplateRefusal } from '@/lib/automations/template-check';
import { isVariableMap } from '@/lib/commerce/variable-map';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { maskContactIdentifier, resolvePhoneMask } from '@/lib/inbox/masking-apply';
import { listRuleTemplates, type RuleTemplateDto } from '@/lib/integrations/shopify/rules';
import { auditTx } from '@/lib/payments/ledger';
import { encrypt } from '@/lib/whatsapp/encryption';
import { fetchIndiamartLeads, indiamartKeyFingerprint, parseIndiamartKey } from './api';
import {
  FIRST_LOOKBACK_MS, INDIAMART_TEMPLATE_FIELDS, MIN_CALL_GAP_MS, PULL_INTERVAL_MS, type IndiamartErrorCode, type IndiamartFollowupStatus,
} from './config';

const STATUS: Record<IndiamartErrorCode, number> = {
  invalid_request: 400, invalid_key: 400, consent_required: 400, template_not_found: 400, template_not_on_number: 400, template_refused: 400,
  number_not_found: 400, variables_invalid: 400, not_connected: 404, key_in_use: 409, rate_limited: 429, unreachable: 502,
};
/** A refusal a route answers with (a fixed code). */
export class IndiamartRequestError extends Error {
  readonly status: number;
  constructor(readonly code: IndiamartErrorCode) {
    super(code);
    this.name = 'IndiamartRequestError';
    this.status = STATUS[code];
  }
}

export interface IndiamartActor { accountId: string; userId: string; role: 'owner' | 'admin' | 'agent' | 'viewer' }

/** A worker transaction for one workspace. No role check: the caller has done it. */
const indiamartWorkerTx = <T>(accountId: string, work: (tx: TenantTransaction) => Promise<T>): Promise<T> =>
  withTenant({ accountId, role: 'owner' }, work, getWorkerPrisma());

const lock = (tx: TenantTransaction, accountId: string) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`indiamart:${accountId}`}, 0))`;

// ---------------------------------------------------------------- what the card shows

export interface IndiamartConnectionDto {
  status: 'active' | 'key_invalid';
  keyLast4: string;
  lastPullAt: string | null;
  lastLeadAt: string | null;
  lastErrorCode: string | null;
  connectedAt: string;
}
export interface IndiamartRuleDto {
  enabled: boolean;
  templateName: string;
  templateLanguage: string | null;
  whatsappConfigId: string | null;
  variableMap: Record<string, string>;
  consentConfirmedAt: string | null;
}
export interface IndiamartRecentLeadDto {
  id: string;
  queryType: string | null;
  queryTime: string | null;
  senderName: string | null;
  productName: string | null;
  followupStatus: IndiamartFollowupStatus | null;
  followupReason: string | null;
}
export interface IndiamartSettings {
  connection: IndiamartConnectionDto | null;
  rule: IndiamartRuleDto | null;
  templates: RuleTemplateDto[];
  fields: readonly string[];
  recent: IndiamartRecentLeadDto[];
}

interface Row {
  status: 'active' | 'key_invalid'; key_last4: string; last_pull_at: Date | null; last_lead_at: Date | null; last_error_code: string | null;
  connected_at: Date; followup_enabled: boolean; template_name: string | null; template_language: string | null;
  whatsapp_config_id: string | null; variable_map: unknown; consent_confirmed_at: Date | null;
}
interface LeadRow {
  id: string; query_type: string | null; query_time: Date | null; sender_name: string | null; product_name: string | null;
  followup_status: IndiamartFollowupStatus | null; followup_reason: string | null;
}

/** Read with the member's own rights: row-level security shows the enquiries to an admin only. */
export async function getIndiamartSettings(actor: IndiamartActor): Promise<IndiamartSettings> {
  const { accountId, userId, role } = actor;
  return withTenant({ accountId, userId, role }, async (tx) => {
    const [row] = await tx.$queryRaw<Row[]>`
      SELECT status, key_last4, last_pull_at, last_lead_at, last_error_code, connected_at, followup_enabled, template_name, template_language,
        whatsapp_config_id::text AS whatsapp_config_id, variable_map, consent_confirmed_at
      FROM indiamart_connections WHERE account_id=${accountId}::uuid`;
    const recent = await tx.$queryRaw<LeadRow[]>`
      SELECT id::text AS id, query_type, query_time, sender_name, product_name, followup_status, followup_reason
      FROM indiamart_leads WHERE account_id=${accountId}::uuid AND status='stored' ORDER BY received_at DESC, id DESC LIMIT 20`;
    return {
      connection: row ? {
        status: row.status, keyLast4: row.key_last4, lastPullAt: row.last_pull_at?.toISOString() ?? null,
        lastLeadAt: row.last_lead_at?.toISOString() ?? null, lastErrorCode: row.last_error_code, connectedAt: row.connected_at.toISOString(),
      } : null,
      rule: row?.template_name ? {
        enabled: row.followup_enabled, templateName: row.template_name, templateLanguage: row.template_language,
        whatsappConfigId: row.whatsapp_config_id, variableMap: isVariableMap(row.variable_map) ? row.variable_map : {},
        consentConfirmedAt: row.consent_confirmed_at?.toISOString() ?? null,
      } : null,
      templates: await listRuleTemplates(tx, accountId),
      fields: INDIAMART_TEMPLATE_FIELDS,
      recent: recent.map((lead) => ({
        id: lead.id, queryType: lead.query_type, queryTime: lead.query_time?.toISOString() ?? null, senderName: lead.sender_name,
        productName: lead.product_name, followupStatus: lead.followup_status, followupReason: lead.followup_reason,
      })),
    };
  });
}

// ---------------------------------------------------------------- enquiries without a contact

/** An enquiry no contact holds (no usable number, or the contact was deleted), so erasing a contact never reaches it. */
export interface IndiamartUnlinkedLeadDto {
  id: string;
  receivedAt: string;
  senderName: string | null;
  senderPhone: string | null;
  senderEmail: string | null;
  senderCompany: string | null;
  productName: string | null;
}
export interface IndiamartUnlinkedLeads { leads: IndiamartUnlinkedLeadDto[]; /** Ask with this id for older ones; null at the end. */ next: string | null }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UNLINKED_PAGE = 20;

/** Read with the member's own rights: row-level security shows the enquiries to an admin only. `before` may have been erased since. */
export async function listUnlinkedIndiamartLeads(actor: IndiamartActor, before: string | null): Promise<IndiamartUnlinkedLeads> {
  if (before !== null && !UUID.test(before)) throw new IndiamartRequestError('invalid_request');
  const { accountId, userId, role } = actor;
  const rows = await withTenant({ accountId, userId, role }, (tx) => tx.$queryRaw<{ id: string; received_at: Date; sender_name: string | null;
    sender_phone: string | null; sender_email: string | null; sender_company: string | null; product_name: string | null }[]>`
    SELECT id::text AS id, received_at, sender_name, sender_phone, sender_email, sender_company, product_name FROM indiamart_leads
    WHERE account_id=${accountId}::uuid AND status='stored' AND contact_id IS NULL
      AND (${before}::uuid IS NULL OR (received_at, id) < (SELECT b.received_at, b.id FROM indiamart_leads b WHERE b.account_id=${accountId}::uuid AND b.id=${before}::uuid))
    ORDER BY received_at DESC, id DESC LIMIT ${UNLINKED_PAGE + 1}`);
  const mask = await resolvePhoneMask({ accountId, userId, role });
  const page = rows.slice(0, UNLINKED_PAGE);
  return {
    leads: page.map((row) => ({ id: row.id, receivedAt: row.received_at.toISOString(), senderName: row.sender_name,
      senderPhone: mask ? (maskContactIdentifier(row.sender_phone) as string | null) : row.sender_phone,
      senderEmail: row.sender_email, senderCompany: row.sender_company, productName: row.product_name })),
    next: rows.length > UNLINKED_PAGE ? page[page.length - 1].id : null,
  };
}

/** Empties one enquiry and keeps its id, as erasing its contact does (privacy/contact-erasure.ts). False when there is none to empty. */
export async function eraseIndiamartLead(actor: IndiamartActor, id: string): Promise<boolean> {
  if (!UUID.test(id)) return false;
  const { accountId, userId } = actor;
  return indiamartWorkerTx(accountId, async (tx) => {
    const erased = await tx.$executeRaw`UPDATE indiamart_leads SET status='erased', sender_name=NULL, sender_phone=NULL, sender_email=NULL,
        sender_company=NULL, sender_city=NULL, sender_state=NULL, subject=NULL, product_name=NULL, message=NULL, contact_id=NULL
      WHERE account_id=${accountId}::uuid AND id=${id}::uuid AND status='stored'`;
    if (erased) await auditTx(tx, accountId, userId, 'integrations.indiamart_lead_delete', id);
    return erased > 0;
  });
}

// ---------------------------------------------------------------- connect and disconnect

/** A Postgres unique violation, as Prisma wraps it from a raw query. */
function isUniqueViolation(error: unknown): boolean {
  const e = error as { code?: string; meta?: { code?: string; driverAdapterError?: { cause?: { originalCode?: string } } } } | null;
  return e?.code === 'P2002' || e?.meta?.code === '23505' || e?.meta?.driverAdapterError?.cause?.originalCode === '23505';
}

/** Tests the key with one call to IndiaMART, then stores it. The auto-reply rule and the pull position of an existing connection stay. */
export async function connectIndiamart(actor: IndiamartActor, body: unknown): Promise<void> {
  const raw = body && typeof body === 'object' && !Array.isArray(body) ? (body as { apiKey?: unknown }).apiKey : undefined;
  if (typeof raw !== 'string' || raw.length > 200) throw new IndiamartRequestError('invalid_request');
  const key = parseIndiamartKey(raw);
  if (!key) throw new IndiamartRequestError('invalid_key');
  const { accountId, userId } = actor;
  // The test call counts towards IndiaMART's one call every 5 minutes.
  const recent = await indiamartWorkerTx(accountId, (tx) => tx.$queryRaw<unknown[]>`
    SELECT 1 FROM indiamart_connections
    WHERE account_id=${accountId}::uuid AND last_pull_at > now() - ${MIN_CALL_GAP_MS}::float8 * interval '1 millisecond'`);
  if (recent.length) throw new IndiamartRequestError('rate_limited');
  const now = Date.now();
  // Its enquiries are not stored: the first scheduled pull reads the same time again.
  const { kind } = await fetchIndiamartLeads(key, new Date(now - PULL_INTERVAL_MS), new Date(now));
  if (kind === 'key_invalid') throw new IndiamartRequestError('invalid_key');
  if (kind === 'throttled' || kind === 'blocked') throw new IndiamartRequestError('rate_limited');
  // 'too_large': the key works, and the pulls ask for less at a time.
  if (kind !== 'leads' && kind !== 'empty' && kind !== 'too_large') throw new IndiamartRequestError('unreachable');

  const sealed = encrypt(key), fingerprint = indiamartKeyFingerprint(key), last4 = key.slice(-4);
  try {
    await indiamartWorkerTx(accountId, async (tx) => {
      await lock(tx, accountId);
      const [current] = await tx.$queryRaw<{ key_fingerprint: string }[]>`
        SELECT key_fingerprint FROM indiamart_connections WHERE account_id=${accountId}::uuid`;
      const [row] = await tx.$queryRaw<{ id: string }[]>`
        INSERT INTO indiamart_connections AS c(account_id, credentials_enc, key_fingerprint, key_last4, last_pull_at, next_pull_at, pulled_until, connected_by)
        VALUES(${accountId}::uuid, ${sealed}, ${fingerprint}, ${last4}, now(), now() + ${MIN_CALL_GAP_MS}::float8 * interval '1 millisecond',
          now() - ${FIRST_LOOKBACK_MS}::float8 * interval '1 millisecond', ${userId}::uuid)
        ON CONFLICT (account_id) DO UPDATE SET status='active', credentials_enc=EXCLUDED.credentials_enc, key_fingerprint=EXCLUDED.key_fingerprint,
          key_last4=EXCLUDED.key_last4, last_error_code=NULL, failure_count=0, last_pull_at=EXCLUDED.last_pull_at, next_pull_at=EXCLUDED.next_pull_at,
          pulled_until=COALESCE(c.pulled_until, EXCLUDED.pulled_until), connected_by=EXCLUDED.connected_by, connected_at=now()
        RETURNING id::text AS id`;
      await auditTx(tx, accountId, userId, 'integrations.indiamart_connect', row.id, { same_key: current?.key_fingerprint === fingerprint });
    });
  } catch (error) {
    // One key belongs to one workspace: two would break IndiaMART's limit for both.
    if (isUniqueViolation(error)) throw new IndiamartRequestError('key_in_use');
    throw error;
  }
}

/**
 * Deletes the key and the auto-reply rule, and pulling stops. The stored enquiries stay, so a reconnect imports nothing twice. Works while
 * the switch is off.
 */
export async function disconnectIndiamart(actor: IndiamartActor): Promise<void> {
  const { accountId, userId } = actor;
  await indiamartWorkerTx(accountId, async (tx) => {
    await lock(tx, accountId);
    const [row] = await tx.$queryRaw<{ id: string }[]>`
      DELETE FROM indiamart_connections WHERE account_id=${accountId}::uuid RETURNING id::text AS id`;
    if (row) await auditTx(tx, accountId, userId, 'integrations.indiamart_disconnect', row.id);
  });
}

// ---------------------------------------------------------------- the auto-reply rule

const FIELDS = new Set<string>(INDIAMART_TEMPLATE_FIELDS);
export const IndiamartRuleBody = z.object({
  enabled: z.boolean(),
  templateName: z.string().regex(/^[a-z0-9_]{1,512}$/),
  templateLanguage: z.string().trim().max(15).nullable().optional(),
  whatsappConfigId: z.string().uuid().nullable().optional(),
  variableMap: z.record(z.string(), z.string()).refine((m) => isVariableMap(m) && Object.values(m).every((f) => FIELDS.has(f))),
  consentConfirmed: z.boolean(),
}).refine((rule) => !rule.enabled || rule.consentConfirmed, { message: 'consent_required', path: ['consentConfirmed'] });

type TemplateRow = NonNullable<Parameters<typeof automationTemplateRefusal>[0]> & { waba_id: string | null };

interface StoredRule {
  id: string; followup_enabled: boolean; consent_confirmed_at: Date | null; template_name: string | null; template_language: string | null;
  whatsapp_config_id: string | null; variable_map: unknown;
}
type RuleInput = z.infer<typeof IndiamartRuleBody>;

/** Refuses a template, number or variables the auto-reply could not send with. */
async function checkRuleTx(tx: TenantTransaction, accountId: string, input: RuleInput): Promise<void> {
  // shortcut: same steps as meta-ads/lead-followup.ts; merge the two once both are live
  const language = input.templateLanguage || null;
  const configId = input.whatsappConfigId || null;
  let templates = await tx.$queryRaw<TemplateRow[]>`
    SELECT waba_id, body_text, header_type, header_content, buttons, template_kind, cards, lto FROM message_templates
    WHERE account_id=${accountId}::uuid AND name=${input.templateName} AND upper(status)='APPROVED'
      AND (${language}::text IS NULL OR lower(language)=lower(${language}::text))`;
  if (!templates.length) throw new IndiamartRequestError('template_not_found');
  if (configId) {
    const [number] = await tx.$queryRaw<{ waba_id: string | null }[]>`
      SELECT waba_id FROM whatsapp_config WHERE account_id=${accountId}::uuid AND id=${configId}::uuid`;
    if (!number) throw new IndiamartRequestError('number_not_found');
    if (number.waba_id) templates = templates.filter((t) => !t.waba_id || t.waba_id === number.waba_id);
    if (!templates.length) throw new IndiamartRequestError('template_not_on_number');
  }
  // Every stored version the send could pick must be sendable with these values.
  if (templates.some((t) => automationTemplateRefusal(t))) throw new IndiamartRequestError('template_refused');
  const mapped = Object.keys(input.variableMap).length;
  for (const { body_text } of templates) {
    const count = Math.max(0, ...[...(body_text ?? '').matchAll(/\{\{\s*(\d{1,2})\s*\}\}/g)].map((m) => Number(m[1])));
    if (mapped !== count || Array.from({ length: count }, (_, i) => String(i + 1)).some((n) => !input.variableMap[n]))
      throw new IndiamartRequestError('variables_invalid');
  }
}

/** Saves the rule of the connected account. It cannot be on without the admin's confirmation (a database check refuses it too).
 * Switching it off or withdrawing the confirmation always works: when the template, number or variables can no longer be used, the stored
 * ones stay. */
export async function saveIndiamartRule(actor: IndiamartActor, body: unknown): Promise<void> {
  const parsed = IndiamartRuleBody.safeParse(body);
  if (!parsed.success)
    throw new IndiamartRequestError(parsed.error.issues.some((issue) => issue.message === 'consent_required') ? 'consent_required' : 'invalid_request');
  const input = parsed.data;
  const { accountId, userId } = actor;
  await indiamartWorkerTx(accountId, async (tx) => {
    await lock(tx, accountId);
    const [connection] = await tx.$queryRaw<StoredRule[]>`
      SELECT id::text AS id, followup_enabled, consent_confirmed_at, template_name, template_language, whatsapp_config_id::text AS whatsapp_config_id,
        variable_map FROM indiamart_connections WHERE account_id=${accountId}::uuid`;
    if (!connection) throw new IndiamartRequestError('not_connected');

    const consent = input.consentConfirmed;
    const enabled = input.enabled && consent;
    let rule = { name: input.templateName as string | null, language: input.templateLanguage || null, configId: input.whatsappConfigId || null,
      variables: input.variableMap as unknown };
    try {
      await checkRuleTx(tx, accountId, input);
    } catch (error) {
      const stops = !enabled && (connection.followup_enabled || (!consent && !!connection.consent_confirmed_at));
      if (!stops || !(error instanceof IndiamartRequestError)) throw error;
      rule = { name: connection.template_name, language: connection.template_language, configId: connection.whatsapp_config_id, variables: connection.variable_map };
    }
    await tx.$executeRaw`UPDATE indiamart_connections SET
        followup_enabled=${enabled}, template_name=${rule.name}, template_language=${rule.language}, whatsapp_config_id=${rule.configId}::uuid,
        variable_map=${JSON.stringify(rule.variables)}::jsonb,
        -- The first confirmation stands (who and when) until the box is unticked.
        consent_confirmed_at=CASE WHEN ${consent} THEN COALESCE(consent_confirmed_at, now()) END,
        consent_confirmed_by=CASE WHEN ${consent} THEN CASE WHEN consent_confirmed_at IS NULL THEN ${userId}::uuid ELSE consent_confirmed_by END END,
        -- Enquiries from before the rule was (last) switched on are never messaged.
        followup_enabled_at=CASE WHEN ${enabled} AND NOT followup_enabled THEN now() ELSE followup_enabled_at END
      WHERE account_id=${accountId}::uuid AND id=${connection.id}::uuid`;
    await auditTx(tx, accountId, userId, 'integrations.indiamart_rule', connection.id, { enabled, consent });
  });
}
