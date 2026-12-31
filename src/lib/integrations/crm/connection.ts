// A workspace's CRM connections (v2.1-d): sign-in, settings, disconnect and tokens.
//
// Credentials are stored encrypted in crm_connections.credentials_enc, which the app role cannot read. Connect, disconnect and token
// renewal therefore run on the worker client, after the route has checked the live session and the admin role; every statement names the
// workspace besides row-level security. Nothing here logs a credential, an address or an answer.
import { encrypt, decrypt } from '@/lib/whatsapp/encryption';
import { requireIntegrationRoom } from '@/lib/billing/limits';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { getT } from '@/lib/i18n/translate';
import { createNotification } from '@/lib/inbox/notify';
import { workspaceAdmins } from '@/lib/notifications/emit';
import { auditTx } from '@/lib/payments/ledger';
import {
  aiAutoRefusal, aiFieldAllowed, cleanAiField, CRM_AI_WRITE_FIELDS_BYTES, parseAiWriteFields, parseAiWriteInput, takenFields, type CrmAiAutoRefusal, type CrmAiField, type CrmAiWriteField,
} from './ai-write-fields';
import { validateFieldMap } from './field-map';
import { crmBackfillEnabled, crmChatLogEnabled } from './config';
import { aiCrmReadEnabled, aiCrmWriteEnabled } from '@/lib/ai/crm-reply-flags';
import { callingEnabled } from '@/lib/whatsapp/calling/flag';
import { crmUrlAllowed } from './http';
import { checkCrmState, claimCrmState, newCrmState, pkceChallenge, signCrmState } from './oauth-state';
import {
  CRM_DISPLAY_FIELDS_MAX, CRM_PROVIDER_NAMES, CRM_PROVIDERS, type CrmConnectionDto, type CrmConnectionStatus, type CrmDisplayField, type CrmErrorCode,
  type CrmField, type CrmFieldMapEntry, type CrmProvider, type CrmProviderDto,
} from './providers';
import { cleanValue } from './panel-fields';
import { crmAdapter, crmAvailable } from './registry';
import { CrmError, TOKEN_UNAVAILABLE, type CrmAdapter, type CrmGrant, type CrmSession } from './types';

const STATUS: Partial<Record<CrmErrorCode, number>> = {
  not_enabled: 503, provider_unreachable: 502, unexpected_answer: 502, not_connected: 404, reconnect_needed: 409, not_retryable: 409,
  not_linked: 409, no_phone: 409, needs_review: 409, backfill_running: 409, forbidden: 403,
};
/** A refusal a route answers with (a fixed code). */
export class CrmRequestError extends Error {
  readonly status: number;
  constructor(readonly code: CrmErrorCode) {
    super(code);
    this.name = 'CrmRequestError';
    this.status = STATUS[code] ?? 400;
  }
}

export interface CrmActor { accountId: string; userId: string; sessionId: string; role: 'owner' | 'admin' | 'agent' | 'viewer' }
const tenantOf = (actor: CrmActor) => ({ accountId: actor.accountId, userId: actor.userId, role: actor.role });

/** A worker transaction for one workspace. No role check: the caller has done it. */
export const crmWorkerTx = <T>(accountId: string, work: (tx: TenantTransaction) => Promise<T>): Promise<T> =>
  withTenant({ accountId, role: 'owner' }, work, getWorkerPrisma());

const lock = (tx: TenantTransaction, key: string) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;

// ---------------------------------------------------------------------------
// What the browser sees

interface PublicRow {
  id: string; provider: CrmProvider; status: CrmConnectionStatus; external_account_id: string; external_label: string;
  push_new_contacts: boolean; field_map: CrmFieldMapEntry[]; display_fields: CrmDisplayField[]; last_error_code: string | null; last_synced_at: Date | null;
  connected_at: Date; provider_options: Record<string, string>; log_chats: boolean; log_ai_summaries: boolean; chat_link_field: string | null; scopes: string[];
  log_calls: boolean; call_recording_links: boolean; push_contact_changes: boolean; ai_read_fields: string[]; ai_write_fields: unknown;
}

/** v2.1-k: whether this connection holds the access the chat-link field needs (Zoho: a sign-in for it). */
export const chatLinkReady = (row: Pick<PublicRow, 'provider' | 'scopes'>): boolean =>
  (crmAdapter(row.provider).chatLinkScopes ?? []).every((scope) => row.scopes.includes(scope));

function toDto(row: PublicRow, admin: boolean): CrmConnectionDto {
  return {
    status: row.status,
    connected_at: row.connected_at.toISOString(),
    settings: admin ? {
      external_label: row.external_label, push_new_contacts: row.push_new_contacts, field_map: row.field_map, display_fields: row.display_fields,
      chat_link_field: row.chat_link_field, chat_link_ready: chatLinkReady(row), last_error_code: row.last_error_code, last_synced_at: row.last_synced_at?.toISOString() ?? null,
      ...(Object.keys(row.provider_options).length ? { provider_options: row.provider_options } : {}),
      ...(crmChatLogEnabled() ? { chat_log: { log_chats: row.log_chats, log_ai_summaries: row.log_ai_summaries } } : {}),
      // v2.1-j: the call-log switches, only while WhatsApp calling is on.
      ...(callingEnabled() ? { call_log: { log_calls: row.log_calls, call_recording_links: row.call_recording_links } } : {}),
      // left-b: a change needs the same access as the chat link.
      ...(crmBackfillEnabled() ? { backfill: { push_contact_changes: row.push_contact_changes, changes_ready: chatLinkReady(row) } } : {}),
      ...(aiCrmReadEnabled() ? { ai_read_fields: row.ai_read_fields } : {}),
      ...(aiCrmWriteEnabled() ? { ai_write_fields: parseAiWriteFields(row.ai_write_fields) } : {}),
    } : null,
  };
}

const publicRows = (tx: TenantTransaction, accountId: string) => tx.$queryRaw<PublicRow[]>`
  SELECT id::text AS id, provider, status, external_account_id, external_label, push_new_contacts, field_map, display_fields, last_error_code,
    last_synced_at, connected_at, provider_options, log_chats, log_ai_summaries, chat_link_field, scopes,
    log_calls, call_recording_links, push_contact_changes, ai_read_fields, ai_write_fields
  FROM crm_connections WHERE account_id=${accountId}::uuid`;

export async function crmConnectionRow(tx: TenantTransaction, accountId: string, provider: CrmProvider): Promise<PublicRow | null> {
  return (await publicRows(tx, accountId)).find((row) => row.provider === provider) ?? null;
}

const isAdmin = (actor: CrmActor) => actor.role === 'admin' || actor.role === 'owner';

/** Providers that can be connected here or still have a connection stored. Empty = the card stays hidden. */
export async function listCrmProviders(actor: CrmActor): Promise<CrmProviderDto[]> {
  const rows = await withTenant(tenantOf(actor), (tx) => publicRows(tx, actor.accountId));
  return CRM_PROVIDERS.map((provider) => {
    const row = rows.find((r) => r.provider === provider);
    return { provider, available: crmAvailable(provider), connection: row ? toDto(row, isAdmin(actor)) : null };
  }).filter((entry) => entry.available || entry.connection);
}

// ---------------------------------------------------------------------------
// Connect

function availableAdapter(provider: CrmProvider): CrmAdapter {
  const adapter = crmAdapter(provider);
  if (!adapter.status().enabled) throw new CrmRequestError('not_enabled');
  return adapter;
}

/** The provider's sign-in address and the signed cookie its answer is checked against. `input`: the choices made before signing in, unchecked. */
export function startCrmConnect(actor: CrmActor, provider: CrmProvider, input?: unknown, handoffId?: string): { url: string; cookie: string } {
  const adapter = availableAdapter(provider);
  if (!adapter.authorizeUrl || !adapter.redirectUri) throw new CrmRequestError('not_enabled');
  let options: Record<string, string> | undefined;
  try { options = adapter.parseConnectOptions?.(input); } catch (error) { throw connectError(error); }
  const state = { ...newCrmState({ accountId: actor.accountId, userId: actor.userId, sessionId: actor.sessionId, provider }), ...(options ? { options } : {}), handoffId };
  return {
    url: adapter.authorizeUrl({ state: state.nonce, codeChallenge: pkceChallenge(state.verifier), redirectUri: adapter.redirectUri(), options: options ?? {} }),
    cookie: signCrmState(adapter.stateSecret(), state),
  };
}

/** Adapter codes an admin is told about as they are. */
const SHOWN = ['missing_scopes', 'api_disabled', 'missing_permission', 'no_refresh_token', 'host_not_allowed', 'too_many_fields'] as const;
const shownCode = (error: CrmError): CrmErrorCode | undefined => SHOWN.find((code) => code === error.code);

/** Refusals of pasted keys that tell the admin what to change. */
const KEY_REFUSALS: readonly string[] = ['invalid_host', 'invalid_keys', 'invalid_activity_code', 'activity_required_fields', 'unexpected_answer',
  'no_permission', 'invalid_request'] satisfies CrmErrorCode[];

const connectError = (error: unknown): unknown => {
  if (!(error instanceof CrmError)) return error;
  const shown = shownCode(error);
  if (shown) return new CrmRequestError(shown);
  if (KEY_REFUSALS.includes(error.code)) return new CrmRequestError(error.code as CrmErrorCode);
  if (error.code === 'invalid_options') return new CrmRequestError('invalid_request');
  if (error.code === 'not_available') return new CrmRequestError('not_enabled');
  return new CrmRequestError(error.kind === 'auth' || error.kind === 'rejected' ? 'auth' : 'provider_unreachable');
};

interface CrmAnswer { params: URLSearchParams; cookie: string | null | undefined }
const pendingState = (actor: CrmActor, adapter: CrmAdapter, input: CrmAnswer) => checkCrmState(adapter.stateSecret(), input.cookie, input.params.get('state') ?? '',
  { accountId: actor.accountId, userId: actor.userId, sessionId: actor.sessionId, provider: adapter.provider });

/** Whether an answer belongs to the sign-in this person started. Any site can open the callback address with made-up values. */
export const isOwnCrmAnswer = (actor: CrmActor, provider: CrmProvider, input: CrmAnswer): boolean =>
  pendingState(actor, availableAdapter(provider), input) !== null;

export async function finishCrmConnect(actor: CrmActor, provider: CrmProvider, input: CrmAnswer): Promise<void> {
  const adapter = availableAdapter(provider);
  if (!adapter.exchangeCode || !adapter.redirectUri) throw new CrmRequestError('not_enabled');
  const state = pendingState(actor, adapter, input);
  const code = input.params.get('code') ?? '';
  if (!state || !/^[\x21-\x7e]{1,2000}$/.test(code)) throw new CrmRequestError('invalid_state');
  // Before the exchange: a second use of the same state never reaches the provider.
  if (!(await claimCrmState(state.nonce))) throw new CrmRequestError('invalid_state');
  let grant: CrmGrant;
  try {
    grant = await adapter.exchangeCode({ code, verifier: state.verifier, redirectUri: adapter.redirectUri(), params: input.params,
      ...(state.options ? { options: state.options } : {}) });
  } catch (error) { throw connectError(error); }
  await saveGrant(actor, adapter, grant);
}

/** For a CRM that is connected with keys (v2.1-g). */
export async function connectCrmWithKeys(actor: CrmActor, provider: CrmProvider, input: unknown): Promise<void> {
  const adapter = availableAdapter(provider);
  if (!adapter.connectWithKeys) throw new CrmRequestError('not_enabled');
  let grant: CrmGrant;
  try { grant = await adapter.connectWithKeys(input); } catch (error) { throw connectError(error); }
  await saveGrant(actor, adapter, grant);
}

async function saveGrant(actor: CrmActor, adapter: CrmAdapter, grant: CrmGrant): Promise<void> {
  const { accountId, userId } = actor;
  if (!grant.externalAccountId || (grant.apiBase !== null && !crmUrlAllowed(adapter, grant.apiBase))) throw new CrmRequestError('provider_unreachable');
  const sealed = encrypt(JSON.stringify(grant.credentials));
  const options = grant.providerOptions ? JSON.stringify(grant.providerOptions) : null;
  await crmWorkerTx(accountId, async (tx) => {
    await lock(tx, `crm-conn:${accountId}:${adapter.provider}`);
    const current = await crmConnectionRow(tx, accountId, adapter.provider);
    // Waits for a renewal in flight, so that one cannot overwrite the new sign-in or mark it invalid.
    if (current) await lock(tx, `crm-token:${current.id}`);
    if (current?.external_account_id === grant.externalAccountId) {
      await tx.$executeRaw`UPDATE crm_connections SET credentials_enc=${sealed}, token_expires_at=${grant.expiresAt}, external_label=${grant.externalLabel},
          api_base=${grant.apiBase}, scopes=${grant.scopes}::text[], status='active', last_error_code=NULL, connected_by=${userId}::uuid, connected_at=now(),
          provider_options=COALESCE(${options}::jsonb, provider_options),
          -- The chosen fields belong to one object (a Salesforce lead or contact): a new choice there clears them. Reads the old provider_options.
          field_map=CASE WHEN ${options}::jsonb IS NOT NULL AND provider_options->>'create_as' IS DISTINCT FROM ${options}::jsonb->>'create_as'
            THEN '[]'::jsonb ELSE field_map END,
          display_fields=CASE WHEN ${options}::jsonb IS NOT NULL AND provider_options->>'create_as' IS DISTINCT FROM ${options}::jsonb->>'create_as'
            THEN '[]'::jsonb ELSE display_fields END,
          ai_read_fields=CASE WHEN ${options}::jsonb IS NOT NULL AND provider_options->>'create_as' IS DISTINCT FROM ${options}::jsonb->>'create_as'
            THEN '[]'::jsonb ELSE ai_read_fields END,
          ai_write_fields=CASE WHEN ${options}::jsonb IS NOT NULL AND provider_options->>'create_as' IS DISTINCT FROM ${options}::jsonb->>'create_as'
            THEN '[]'::jsonb ELSE ai_write_fields END
        WHERE account_id=${accountId}::uuid AND id=${current.id}::uuid`;
      await auditTx(tx, accountId, userId, 'integrations.crm_reconnect', current.id, { provider: adapter.provider });
      return;
    }
    // Another account in the CRM: the old links point at records that are not there, so they go with the old row. Its place in the plan is reused.
    if (current) await tx.$executeRaw`DELETE FROM crm_connections WHERE account_id=${accountId}::uuid AND id=${current.id}::uuid`;
    else await requireIntegrationRoom(tx, accountId);
    const [row] = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO crm_connections(account_id, provider, credentials_enc, token_expires_at, external_account_id, external_label, api_base, scopes, connected_by, provider_options)
      VALUES(${accountId}::uuid, ${adapter.provider}, ${sealed}, ${grant.expiresAt}, ${grant.externalAccountId}, ${grant.externalLabel}, ${grant.apiBase},
        ${grant.scopes}::text[], ${userId}::uuid, COALESCE(${options}::jsonb, '{}'::jsonb)) RETURNING id::text AS id`;
    await auditTx(tx, accountId, userId, 'integrations.crm_connect', row.id, { provider: adapter.provider });
  });
}

/** Deletes the credentials, the links and the log. Works while the switch is off. The app stays installed in the CRM (see docs/integrations/hubspot.md). */
export async function disconnectCrm(actor: CrmActor, provider: CrmProvider): Promise<void> {
  const { accountId, userId } = actor;
  await crmWorkerTx(accountId, async (tx) => {
    await lock(tx, `crm-conn:${accountId}:${provider}`);
    const [row] = await tx.$queryRaw<{ id: string }[]>`DELETE FROM crm_connections
      WHERE account_id=${accountId}::uuid AND provider=${provider} RETURNING id::text AS id`;
    if (row) await auditTx(tx, accountId, userId, 'integrations.crm_disconnect', row.id, { provider });
  });
}

// ---------------------------------------------------------------------------
// Settings

async function requireConnectionId(actor: CrmActor, provider: CrmProvider): Promise<string> {
  const row = await withTenant(tenantOf(actor), (tx) => crmConnectionRow(tx, actor.accountId, provider));
  if (!row) throw new CrmRequestError('not_connected');
  if (row.status !== 'active') throw new CrmRequestError('reconnect_needed');
  return row.id;
}

/** Asks the CRM for fields of the active connection; its refusals as the routes answer them. */
async function readCrmFields<T>(actor: CrmActor, provider: CrmProvider, read: (adapter: CrmAdapter, session: CrmSession) => Promise<T>): Promise<T> {
  availableAdapter(provider);
  const connectionId = await requireConnectionId(actor, provider);
  try {
    return await withCrmSession(actor.accountId, connectionId, read);
  } catch (error) {
    if (!(error instanceof CrmError)) throw error;
    throw new CrmRequestError(shownCode(error)
      ?? (error.kind === 'auth' ? 'reconnect_needed' : error.code === 'not_allowed' ? 'missing_scopes' : 'provider_unreachable'));
  }
}

/** 'map': the CRM fields an admin may fill from a custom field; the ones we fill already are left out. 'display': the ones that may be shown. */
export async function listCrmFields(actor: CrmActor, provider: CrmProvider, purpose: 'map' | 'display' = 'map'): Promise<CrmField[]> {
  const fields = await readCrmFields(actor, provider, (adapter, session) => adapter.listFields(session, purpose));
  if (purpose === 'display') return fields;
  const core = new Set(Object.values(crmAdapter(provider).coreFields));
  return fields.filter((field) => !core.has(field.name));
}

/** v3.4-e: the CRM's fields the AI may propose a value for, and whether the owner may mark each "apply without asking" or why not. */
export async function listCrmAiFields(actor: CrmActor, provider: CrmProvider): Promise<(CrmAiField & { auto_allowed: boolean; auto_refused: CrmAiAutoRefusal | null })[]> {
  if (!aiCrmWriteEnabled()) throw new CrmRequestError('not_enabled');
  const { coreFields } = availableAdapter(provider);
  const row = await withTenant(tenantOf(actor), (tx) => crmConnectionRow(tx, actor.accountId, provider));
  if (!row) throw new CrmRequestError('not_connected');
  const taken = takenFields(coreFields, row);
  return (await readCrmFields(actor, provider, (adapter, session) => adapter.listFields(session, 'ai'))).flatMap((listed) => {
    const field = cleanAiField(listed);
    if (!field || !aiFieldAllowed(provider, field, taken)) return [];
    const refused = aiAutoRefusal(provider, field);
    return [{ ...field, auto_allowed: !refused, auto_refused: refused }];
  });
}

/** The list as it is stored: names from the admin, everything else about a field from the CRM. A field it does not offer refuses the whole list. */
async function aiWriteFields(actor: CrmActor, provider: CrmProvider, input: unknown): Promise<CrmAiWriteField[]> {
  const entries = parseAiWriteInput(input);
  if (!entries) throw new CrmRequestError('invalid_request');
  if (!entries.length) return [];
  const offered = new Map((await listCrmAiFields(actor, provider)).map((field) => [field.name, field]));
  const fields = entries.map(({ name, when, auto }): CrmAiWriteField => {
    const found = offered.get(name), field = found && cleanAiField(found);
    if (!field || (auto && found.auto_refused)) throw new CrmRequestError('invalid_request');
    return { ...field, when, auto };
  });
  // PostgreSQL writes jsonb with a space after each colon and comma: at most a fifth more than this.
  if (Buffer.byteLength(JSON.stringify(fields)) > CRM_AI_WRITE_FIELDS_BYTES * 0.8) throw new CrmRequestError('ai_list_too_long');
  return fields;
}

/** At most eight different field names, or null. */
function fieldNames(input: unknown): string[] | null {
  if (!Array.isArray(input) || input.length > CRM_DISPLAY_FIELDS_MAX || new Set(input).size !== input.length) return null;
  return input.every((name): name is string => typeof name === 'string' && name.length > 0 && name.length <= 100) ? input : null;
}

/** At most eight different fields the CRM lists, in the order given, each with the CRM's own label. Null when they are not. */
async function displayFields(actor: CrmActor, provider: CrmProvider, input: unknown): Promise<CrmDisplayField[] | null> {
  const names = fieldNames(input);
  if (!names?.length) return names && [];
  const labels = new Map((await listCrmFields(actor, provider, 'display')).map((field) => [field.name, field.label]));
  // 80 characters each keeps eight of them inside the column's 4 KB.
  return names.every((name) => labels.has(name)) ? names.map((name) => ({ name, label: cleanValue(labels.get(name), 80) ?? name })) : null;
}

/**
 * v2.1-k: the chat-link field. A name must be a writable text field the CRM lists and not one the field map fills (with the new map, or
 * the saved one). A new map may not fill the saved link field either. undefined = not given, null = off.
 */
async function chatLinkField(actor: CrmActor, provider: CrmProvider, input: string | null | undefined, map: CrmFieldMapEntry[] | null): Promise<string | null | undefined> {
  const saved = await withTenant(tenantOf(actor), (tx) => crmConnectionRow(tx, actor.accountId, provider));
  if (!saved) throw new CrmRequestError('not_connected');
  const targets = new Set((map ?? saved.field_map).map((entry) => entry.target));
  if (input === undefined) {
    if (map && saved.chat_link_field && targets.has(saved.chat_link_field)) throw new CrmRequestError('invalid_request');
    return undefined;
  }
  if (input === null) return null;
  if (targets.has(input)) throw new CrmRequestError('invalid_request');
  // Zoho: an ordinary sign-in has no change access; the settings offer a sign-in for the chat link instead.
  if (input !== saved.chat_link_field && !chatLinkReady(saved)) throw new CrmRequestError('missing_scopes');
  const field = (await listCrmFields(actor, provider, 'map')).find((f) => f.name === input);
  if (!field || field.type !== 'text') throw new CrmRequestError('invalid_request');
  return input;
}

export async function updateCrmSettings(actor: CrmActor, provider: CrmProvider, body: unknown): Promise<CrmConnectionDto> {
  const input = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  const push = input.push_new_contacts;
  // v2.1-i: the two chat-log switches, only while CRM_CHAT_LOG_ENABLED is on. v2.1-k: the chat-link field.
  const logChats = input.log_chats, logSummaries = input.log_ai_summaries;
  const chatLogGiven = logChats !== undefined || logSummaries !== undefined;
  const linkGiven = input.chat_link_field !== undefined;
  // v2.1-j: the two call-log switches, only while WhatsApp calling is on.
  const logCalls = input.log_calls, recordingLinks = input.call_recording_links;
  const callLogGiven = logCalls !== undefined || recordingLinks !== undefined;
  // left-b: "Send later changes", only while CRM_BACKFILL_ENABLED is on.
  const changes = input.push_contact_changes;
  // v3.4-d: the shown fields the AI may use, only while AI_CRM_READ_ENABLED is on.
  const aiRead = input.ai_read_fields === undefined ? undefined : fieldNames(input.ai_read_fields);
  if (aiRead === null) throw new CrmRequestError('invalid_request');
  if (aiRead && !aiCrmReadEnabled()) throw new CrmRequestError('not_enabled');
  // v3.4-e: the fields the AI may propose a value for, only while AI_CRM_WRITE_ENABLED is on.
  const aiWriteGiven = input.ai_write_fields !== undefined;
  if (aiWriteGiven && !aiCrmWriteEnabled()) throw new CrmRequestError('not_enabled');
  if ((push === undefined && !aiWriteGiven && aiRead === undefined && changes === undefined && input.field_map === undefined && input.display_fields === undefined && !chatLogGiven && !linkGiven && !callLogGiven)
    || (push !== undefined && typeof push !== 'boolean') || (changes !== undefined && typeof changes !== 'boolean')) throw new CrmRequestError('invalid_request');
  if ((logChats !== undefined && typeof logChats !== 'boolean') || (logSummaries !== undefined && typeof logSummaries !== 'boolean')) throw new CrmRequestError('invalid_request');
  if (linkGiven && input.chat_link_field !== null && (typeof input.chat_link_field !== 'string' || !input.chat_link_field || input.chat_link_field.length > 200))
    throw new CrmRequestError('invalid_request');
  if (chatLogGiven && !crmChatLogEnabled()) throw new CrmRequestError('not_enabled');
  if ((logCalls !== undefined && typeof logCalls !== 'boolean') || (recordingLinks !== undefined && typeof recordingLinks !== 'boolean')) throw new CrmRequestError('invalid_request');
  if (callLogGiven && !callingEnabled()) throw new CrmRequestError('not_enabled');
  if (changes !== undefined && !crmBackfillEnabled()) throw new CrmRequestError('not_enabled');
  let map: CrmFieldMapEntry[] | null = null;
  if (input.field_map !== undefined) {
    const custom = await withTenant(tenantOf(actor), (tx) => tx.$queryRaw<{ id: string }[]>`
      SELECT id::text AS id FROM custom_fields WHERE account_id=${actor.accountId}::uuid`);
    const empty = Array.isArray(input.field_map) && input.field_map.length === 0;
    map = validateFieldMap(input.field_map, new Set(custom.map((c) => c.id)), empty ? [] : await listCrmFields(actor, provider));
    if (!map) throw new CrmRequestError('invalid_request');
  }
  const shown = input.display_fields === undefined ? null : await displayFields(actor, provider, input.display_fields);
  if (input.display_fields !== undefined && !shown) throw new CrmRequestError('invalid_request');
  const link = linkGiven || map ? await chatLinkField(actor, provider, linkGiven ? input.chat_link_field as string | null : undefined, map) : undefined;
  const aiWrite = aiWriteGiven ? await aiWriteFields(actor, provider, input.ai_write_fields) : null;
  // The app role: its policy asks for an admin again, and it may change these columns only.
  return withTenant(tenantOf(actor), async (tx) => {
    // Checked again on the locked row: two admins saving at once (one the map, one the link field) cannot leave the link on a mapped field.
    const [locked] = await tx.$queryRaw<Pick<PublicRow, 'provider' | 'scopes' | 'field_map' | 'chat_link_field' | 'display_fields' | 'ai_read_fields' | 'ai_write_fields'>[]>`SELECT provider, scopes, field_map, chat_link_field,
        display_fields, ai_read_fields, ai_write_fields
      FROM crm_connections WHERE account_id=${actor.accountId}::uuid AND provider=${provider} FOR UPDATE`;
    if (!locked) throw new CrmRequestError('not_connected');
    if (changes === true && !chatLinkReady(locked)) throw new CrmRequestError('missing_scopes');
    const finalLink = linkGiven ? link ?? null : locked.chat_link_field;
    if (finalLink && (map ?? locked.field_map).some((entry) => entry.target === finalLink)) throw new CrmRequestError('invalid_request');
    // v3.4-e: a field has one writer. The AI's list never holds one that the map or the chat link fills, and the other way round.
    const before = parseAiWriteFields(locked.ai_write_fields), finalWrite = aiWrite ?? before;
    const taken = takenFields(crmAdapter(provider).coreFields, { field_map: map ?? locked.field_map, chat_link_field: finalLink });
    if ((aiWrite || map || linkGiven) && finalWrite.some((field) => taken.has(field.name))) throw new CrmRequestError('invalid_request');
    if (aiWrite?.length && !chatLinkReady(locked)) throw new CrmRequestError('missing_scopes');
    // Only the owner lets a field be written without asking. An admin may keep such an entry exactly as it is, or take it away.
    if (actor.role !== 'owner' && aiWrite?.some((field) => field.auto && !before.some((old) => old.auto && old.name === field.name && old.when === field.when)))
      throw new CrmRequestError('forbidden');
    // Only a shown field can be ticked. A field that is no longer shown loses its tick, so showing it again later does not bring the tick back.
    const shownNames = new Set((shown ?? locked.display_fields).map((field) => field.name));
    if (aiRead?.some((name) => !shownNames.has(name))) throw new CrmRequestError('invalid_request');
    const ticked = aiRead ?? (shown ? locked.ai_read_fields.filter((name) => shownNames.has(name)) : null);
    const [row] = await tx.$queryRaw<{ id: string }[]>`UPDATE crm_connections
      SET push_new_contacts=COALESCE(${push ?? null}::boolean, push_new_contacts), field_map=COALESCE(${map ? JSON.stringify(map) : null}::jsonb, field_map),
        display_fields=COALESCE(${shown ? JSON.stringify(shown) : null}::jsonb, display_fields)
        , ai_read_fields=COALESCE(${ticked ? JSON.stringify(ticked) : null}::jsonb, ai_read_fields)
        , ai_write_fields=COALESCE(${aiWrite ? JSON.stringify(aiWrite) : null}::jsonb, ai_write_fields)
        , log_chats=COALESCE(${typeof logChats === 'boolean' ? logChats : null}::boolean, log_chats)
        , log_ai_summaries=COALESCE(${typeof logSummaries === 'boolean' ? logSummaries : null}::boolean, log_ai_summaries)
        , log_calls=COALESCE(${typeof logCalls === 'boolean' ? logCalls : null}::boolean, log_calls)
        , call_recording_links=COALESCE(${typeof recordingLinks === 'boolean' ? recordingLinks : null}::boolean, call_recording_links)
        , push_contact_changes=COALESCE(${typeof changes === 'boolean' ? changes : null}::boolean, push_contact_changes)
        , chat_link_field=CASE WHEN ${linkGiven}::boolean THEN ${link ?? null}::text ELSE chat_link_field END
      WHERE account_id=${actor.accountId}::uuid AND provider=${provider} RETURNING id::text AS id`;
    const saved = row ? await crmConnectionRow(tx, actor.accountId, provider) : null;
    if (!saved) throw new CrmRequestError('not_connected');
    await auditTx(tx, actor.accountId, actor.userId, 'integrations.crm_settings', saved.id,
      { provider, ...(typeof push === 'boolean' ? { push_new_contacts: push } : {}), ...(map ? { fields: map.length } : {}), ...(shown ? { display_fields: shown.length } : {}), ...(aiRead ? { ai_read_fields: aiRead.length } : {}),
        ...(aiWrite ? { ai_write_fields: aiWrite.length, ai_write_auto: aiWrite.filter((field) => field.auto).length } : {}),
        ...(typeof logChats === 'boolean' ? { log_chats: logChats } : {}), ...(typeof logSummaries === 'boolean' ? { log_ai_summaries: logSummaries } : {}),
        ...(typeof logCalls === 'boolean' ? { log_calls: logCalls } : {}), ...(typeof recordingLinks === 'boolean' ? { call_recording_links: recordingLinks } : {}),
        ...(typeof changes === 'boolean' ? { push_contact_changes: changes } : {}),
        ...(linkGiven ? { chat_link: !!link } : {}) });
    return toDto(saved, true);
  });
}

// ---------------------------------------------------------------------------
// Tokens

/** Renew a token this close to its end. */
const EXPIRY_MARGIN_MS = 60_000;

interface TokenRow {
  provider: CrmProvider; status: CrmConnectionStatus; credentials_enc: string; token_expires_at: Date | null; external_account_id: string;
  api_base: string | null; connected_at: Date; provider_options: Record<string, string>;
}

function open(sealed: string): Record<string, string> {
  return JSON.parse(decrypt(sealed)) as Record<string, string>;
}
/** Every value: a CRM connected with keys has no access_token, and a late refusal must not spoil keys that were just replaced. */
const sameCredentials = (a: Record<string, string>, b: Record<string, string>) =>
  Object.keys({ ...a, ...b }).every((name) => a[name] === b[name]);

/** The sign-in no longer works. Only while the row still holds the credentials that were refused. Tells each admin once per sign-in. */
async function markInvalidTx(tx: TenantTransaction, accountId: string, connectionId: string, row: TokenRow, code: string): Promise<void> {
  const changed = await tx.$executeRaw`UPDATE crm_connections SET status='token_invalid', last_error_code=${code}
    WHERE account_id=${accountId}::uuid AND id=${connectionId}::uuid AND status='active' AND credentials_enc=${row.credentials_enc}`;
  if (!changed) return;
  const t = getT('Crm.alert'), provider = CRM_PROVIDER_NAMES[row.provider];
  await createNotification(tx, {
    accountId, userIds: await workspaceAdmins(tx, accountId), event: 'automation_notice', title: t('title', { provider }), body: t('text', { provider }),
    link: '/settings?tab=connections', dedupeKey: `crm-auth:${connectionId}:${row.connected_at.getTime()}`,
  });
}

/**
 * One worker transaction under a lock per connection: the stored token while it has more than a minute left, otherwise a new one. The
 * renewal is the one call made while a lock is held: two renewals at once could leave the connection with a dead token.
 * `rejected`: the credentials a call was just refused with; they are renewed only if they are still the stored ones.
 */
async function sessionTx(accountId: string, connectionId: string, rejected?: Record<string, string>): Promise<CrmSession> {
  const outcome = await crmWorkerTx(accountId, async (tx): Promise<CrmSession | CrmError> => {
    await lock(tx, `crm-token:${connectionId}`);
    const [row] = await tx.$queryRaw<TokenRow[]>`SELECT provider, status, credentials_enc, token_expires_at, external_account_id, api_base, connected_at,
        provider_options
      FROM crm_connections WHERE account_id=${accountId}::uuid AND id=${connectionId}::uuid`;
    if (!row || row.status !== 'active') return new CrmError('auth', 'reconnect_needed');
    const adapter = crmAdapter(row.provider);
    if (!adapter.status().enabled) return new CrmError('rejected', 'not_available');
    const stored = open(row.credentials_enc);
    const session: CrmSession = { connectionId, credentials: stored, externalAccountId: row.external_account_id, apiBase: row.api_base,
      providerOptions: row.provider_options };
    const fresh = row.token_expires_at === null || row.token_expires_at.getTime() > Date.now() + EXPIRY_MARGIN_MS;
    if (rejected ? !sameCredentials(stored, rejected) : fresh) return session;
    const invalid = async (code: string) => {
      await markInvalidTx(tx, accountId, connectionId, row, code);
      return new CrmError('auth', 'reconnect_needed');
    };
    if (!adapter.refresh) return invalid('api_unauthorized');
    let grant: CrmGrant;
    try {
      grant = await adapter.refresh(stored);
    } catch (error) {
      if (!(error instanceof CrmError)) throw error;
      // Returned, not thrown: the mark must be saved with this transaction.
      return error.kind === 'auth' ? invalid('invalid_grant') : new CrmError('unavailable', TOKEN_UNAVAILABLE);
    }
    // Never carry on with a token for another account of the CRM: contacts would land there.
    if (grant.externalAccountId && grant.externalAccountId !== row.external_account_id) return invalid('account_changed');
    // A CRM account can move to another address (Salesforce). The adapter has checked it; it is checked again here.
    const moved = grant.apiBase !== null && grant.apiBase !== row.api_base ? grant.apiBase : null;
    if (moved && !crmUrlAllowed(adapter, moved)) return new CrmError('unavailable', TOKEN_UNAVAILABLE);
    const credentials = { ...stored, ...grant.credentials };
    const kept = await tx.$executeRaw`UPDATE crm_connections SET credentials_enc=${encrypt(JSON.stringify(credentials))}, token_expires_at=${grant.expiresAt},
        last_error_code=NULL, api_base=COALESCE(${moved}, api_base), external_label=COALESCE(${moved ? grant.externalLabel : null}, external_label)
      WHERE account_id=${accountId}::uuid AND id=${connectionId}::uuid`;
    // Disconnected while the CRM answered: nothing more is sent.
    return kept ? { ...session, credentials, apiBase: moved ?? session.apiBase } : new CrmError('auth', 'reconnect_needed');
  });
  if (outcome instanceof CrmError) throw outcome;
  return outcome;
}

/** A 401 with a token renewed a moment ago: the CRM withdrew our access. */
async function markRejected(accountId: string, connectionId: string, refused: Record<string, string>): Promise<void> {
  await crmWorkerTx(accountId, async (tx) => {
    await lock(tx, `crm-token:${connectionId}`);
    const [row] = await tx.$queryRaw<TokenRow[]>`SELECT provider, status, credentials_enc, token_expires_at, external_account_id, api_base, connected_at,
        provider_options
      FROM crm_connections WHERE account_id=${accountId}::uuid AND id=${connectionId}::uuid AND status='active'`;
    if (row && sameCredentials(open(row.credentials_enc), refused)) await markInvalidTx(tx, accountId, connectionId, row, 'api_unauthorized');
  });
}

/**
 * Runs CRM calls with a usable token, no transaction open. After a 401 the token is renewed and `work` runs once more, so `work` must hold at
 * most one write: a 401 says that write was refused. Throws CrmError: 'auth' when an admin has to sign in again.
 */
export async function withCrmSession<T>(accountId: string, connectionId: string, work: (adapter: CrmAdapter, session: CrmSession) => Promise<T>): Promise<T> {
  const provider = await crmWorkerTx(accountId, async (tx) => (await tx.$queryRaw<{ provider: CrmProvider }[]>`
    SELECT provider FROM crm_connections WHERE account_id=${accountId}::uuid AND id=${connectionId}::uuid`)[0]?.provider);
  if (!provider) throw new CrmError('auth', 'reconnect_needed');
  const adapter = crmAdapter(provider);
  const session = await sessionTx(accountId, connectionId);
  try {
    return await work(adapter, session);
  } catch (error) {
    if (!(error instanceof CrmError) || error.kind !== 'auth') throw error;
  }
  const renewed = await sessionTx(accountId, connectionId, session.credentials);
  try {
    return await work(adapter, renewed);
  } catch (error) {
    if (!(error instanceof CrmError) || error.kind !== 'auth') throw error;
    await markRejected(accountId, connectionId, renewed.credentials);
    throw new CrmError('auth', 'reconnect_needed');
  }
}
