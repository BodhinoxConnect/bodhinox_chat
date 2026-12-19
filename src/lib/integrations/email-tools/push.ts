// v2.4-g, job email_tools.push: one lead to the workspace's Mailchimp audience.
//
// A push row (unique per connection and lead) is claimed before the call, so a second job for the same lead finds it settled and sends
// nothing. The one call is Mailchimp's create-only "add member" with status 'pending' (double opt-in), and 'Member Exists' counts as
// done, so a retry after an unclear answer cannot add a second member, send a second confirmation email or change an existing member:
// that is why no outbound intent is needed here. A connection whose key was refused or that has no audience records the lead as skipped.
// Consent is checked again when the job runs: a web form's consent answer must be true and its fields still the right types.
// Logs carry codes and ids only: never the email, the name, the key, the address or the answer.
import { decrypt } from '@/lib/whatsapp/encryption';
import type { TenantTransaction } from '@/lib/db/tenant';
import { isFormEmail } from '@/lib/web-forms/answers';
import { normaliseFormDefinition } from '@/lib/whatsapp/forms/definition';
import type { FormAnswers } from '@/lib/whatsapp/forms/responses';
import { emailToolsEnabled, type EmailToolPushCode } from './config';
import { emailToolWorkerTx, markKeyInvalid } from './connection';
import { mailchimpAddMember, parseMailchimpKey } from './mailchimp';
import type { EmailToolPushPayload } from './queue';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A flow step's key (flow_nodes.node_key; any text up to 100 characters, no line breaks), kept short for the push's dedupe key. */
const NODE_KEY = /^[^\r\n]{1,100}$/;

export interface PushTurn { attempts: number; maxAttempts: number }
export type PushOutcome = 'done' | 'skipped' | 'failed' | null;

/** The payload, or null for anything else (the job completes and nothing is sent). */
export function parsePushPayload(raw: unknown): EmailToolPushPayload | null {
  const p = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : null;
  if (!p || (p.source !== 'web_form' && p.source !== 'flow') || typeof p.subjectId !== 'string' || !UUID.test(p.subjectId)) return null;
  if (p.contactId !== undefined && (typeof p.contactId !== 'string' || !UUID.test(p.contactId))) return null;
  if (p.nodeKey !== undefined && (p.source !== 'flow' || typeof p.nodeKey !== 'string' || !NODE_KEY.test(p.nodeKey))) return null;
  return { source: p.source, subjectId: p.subjectId, ...(typeof p.contactId === 'string' ? { contactId: p.contactId } : {}),
    ...(typeof p.nodeKey === 'string' ? { nodeKey: p.nodeKey } : {}) };
}

/** What the lead says: the member to send, or why not. */
type Lead = { email: string; name: string | null } | { skip: EmailToolPushCode };

interface FormRow { answers: FormAnswers | null; definition: unknown; email_field: string | null; consent_field: string | null }

/** A finished draft's email and name, checked against the form's current definition and its consent answer. */
export function leadFromForm(row: FormRow): Lead {
  const fields = normaliseFormDefinition(row.definition).screens.flatMap((s) => s.fields);
  const emailField = fields.find((f) => f.id === row.email_field);
  const consentField = fields.find((f) => f.id === row.consent_field);
  if (!emailField || emailField.type !== 'email' || !consentField || consentField.type !== 'opt_in') return { skip: 'form_changed' };
  const answers = row.answers ?? {};
  if (answers[consentField.id] !== true) return { skip: 'no_consent' };
  const email = answers[emailField.id];
  if (!isFormEmail(email)) return { skip: 'no_email' };
  const nameField = fields.find((f) => f.save_to?.kind === 'contact_field' && f.save_to.field === 'name');
  const name = nameField ? answers[nameField.id] : undefined;
  return { email: email.trim().toLowerCase(), name: typeof name === 'string' && name.trim() ? name.trim() : null };
}

/** The lead this job names in this workspace, or null when it is not there (another workspace's id finds nothing). */
async function readLead(tx: TenantTransaction, accountId: string, payload: EmailToolPushPayload): Promise<Lead | null> {
  if (payload.source === 'web_form') {
    const [row] = await tx.$queryRaw<FormRow[]>`
      SELECT d.answers, f.definition, f.email_tool_email_field AS email_field, f.email_tool_consent_field AS consent_field
      FROM web_form_drafts d JOIN web_forms f ON f.account_id=d.account_id AND f.id=d.form_id
      WHERE d.account_id=${accountId}::uuid AND d.id=${payload.subjectId}::uuid AND d.status='finished'`;
    return row ? leadFromForm(row) : null;
  }
  const [row] = await tx.$queryRaw<{ email: string | null; name: string | null }[]>`
    SELECT c.email, c.name FROM flow_runs r JOIN contacts c ON c.account_id=r.account_id AND c.id=r.contact_id
    WHERE r.account_id=${accountId}::uuid AND r.id=${payload.subjectId}::uuid`;
  if (!row) return null;
  if (!isFormEmail(row.email)) return { skip: 'no_email' };
  return { email: row.email.trim().toLowerCase(), name: row.name?.trim() ? row.name.trim().slice(0, 255) : null };
}

interface ConnectionRow { id: string; status: string; credentials_enc: string; dc: string; list_id: string | null; list_has_fname: boolean }

const settle = (accountId: string, pushId: string, status: 'done' | 'skipped' | 'failed', code: EmailToolPushCode | null) =>
  emailToolWorkerTx(accountId, (tx) => tx.$executeRaw`UPDATE email_tool_pushes SET status=${status}, code=${code}, settled_at=now()
    WHERE account_id=${accountId}::uuid AND id=${pushId}::uuid AND status='working'`);

export async function handleEmailToolPush(accountId: string, rawPayload: unknown, turn: PushTurn): Promise<PushOutcome> {
  const payload = parsePushPayload(rawPayload);
  if (!payload || !emailToolsEnabled()) return null;
  const claimed = await emailToolWorkerTx(accountId, async (tx) => {
    const [connection] = await tx.$queryRaw<ConnectionRow[]>`
      SELECT id::text AS id, status, credentials_enc, dc, list_id, list_has_fname FROM email_tool_connections
      WHERE account_id=${accountId}::uuid AND provider='mailchimp'`;
    if (!connection) return null;
    const lead = await readLead(tx, accountId, payload);
    if (!lead) return null;
    // One push per form draft, and per flow run and step: a second "Add to Mailchimp list" step of a run (say after the contact gave an
    // email) is not lost behind an earlier step's skip. Mailchimp's create-only add keeps a repeat harmless per contact and audience.
    const dedupeKey = payload.nodeKey ? `${payload.source}:${payload.subjectId}:${payload.nodeKey}` : `${payload.source}:${payload.subjectId}`;
    await tx.$executeRaw`INSERT INTO email_tool_pushes(account_id, connection_id, source, subject_id, dedupe_key)
      VALUES(${accountId}::uuid, ${connection.id}::uuid, ${payload.source}, ${payload.subjectId}::uuid, ${dedupeKey})
      ON CONFLICT (connection_id, dedupe_key) DO NOTHING`;
    const [push] = await tx.$queryRaw<{ id: string; status: string }[]>`SELECT id::text AS id, status FROM email_tool_pushes
      WHERE account_id=${accountId}::uuid AND connection_id=${connection.id}::uuid AND dedupe_key=${dedupeKey}`;
    return push.status === 'working' ? { connection, lead, pushId: push.id } : null;
  });
  if (!claimed) return null;
  const { connection, lead, pushId } = claimed;
  if ('skip' in lead) {
    await settle(accountId, pushId, 'skipped', lead.skip);
    return 'skipped';
  }
  // A connection whose key was refused or that has no audience keeps the lead's trace, so the admin sees what was not sent.
  if (connection.status !== 'active' || !connection.list_id) {
    await settle(accountId, pushId, 'skipped', connection.status !== 'active' ? 'key_invalid' : 'not_connected');
    return 'skipped';
  }
  let auth: ReturnType<typeof parseMailchimpKey> = null;
  try {
    auth = parseMailchimpKey(decrypt(connection.credentials_enc));
  } catch {
    // A rotated or wrong encryption key: the row is settled, never left working.
  }
  if (!auth || auth.dc !== connection.dc) {
    await settle(accountId, pushId, 'failed', 'key_invalid');
    return 'failed';
  }
  // Right before the call: an admin who disconnected (or changed the key or audience) since the claim stops this push.
  const current = await emailToolWorkerTx(accountId, (tx) => tx.$queryRaw<{ same: boolean }[]>`
    SELECT status='active' AND credentials_enc=${connection.credentials_enc} AND list_id=${connection.list_id} AS same
    FROM email_tool_connections WHERE account_id=${accountId}::uuid AND id=${connection.id}::uuid`);
  if (current[0]?.same !== true) {
    await settle(accountId, pushId, 'skipped', 'not_connected');
    return 'skipped';
  }
  const result = await mailchimpAddMember(auth, connection.list_id, { email: lead.email, name: lead.name, listHasFname: connection.list_has_fname });
  if (result.ok) {
    await emailToolWorkerTx(accountId, async (tx) => {
      await tx.$executeRaw`UPDATE email_tool_pushes SET status='done', code=NULL, settled_at=now()
        WHERE account_id=${accountId}::uuid AND id=${pushId}::uuid AND status='working'`;
      await tx.$executeRaw`UPDATE email_tool_connections SET last_pushed_at=now(), last_error_code=NULL
        WHERE account_id=${accountId}::uuid AND id=${connection.id}::uuid`;
    });
    return 'done';
  }
  switch (result.status) {
    case 'refused':
      await settle(accountId, pushId, 'skipped', 'refused_by_tool');
      return 'skipped';
    case 'key_invalid':
      await markKeyInvalid(accountId, connection.id);
      await settle(accountId, pushId, 'failed', 'key_invalid');
      return 'failed';
    case 'list_missing':
      await emailToolWorkerTx(accountId, (tx) => tx.$executeRaw`UPDATE email_tool_connections SET last_error_code='list_missing'
        WHERE account_id=${accountId}::uuid AND id=${connection.id}::uuid`);
      await settle(accountId, pushId, 'failed', 'list_missing');
      return 'failed';
    case 'retry':
      if (turn.attempts >= turn.maxAttempts) {
        await settle(accountId, pushId, 'failed', 'unreachable');
        return 'failed';
      }
      // The queue tries again later; the same add answers 'Member Exists' if the first one got through.
      throw new Error('email_tools.push: unreachable');
    default:
      await settle(accountId, pushId, 'failed', 'unexpected_answer');
      return 'failed';
  }
}
