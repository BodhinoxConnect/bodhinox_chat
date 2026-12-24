// v2.4-g: a workspace's Mailchimp connection: connect by API key, choose the audience, disconnect, and the recent pushes.
//
// The key is stored encrypted in email_tool_connections.credentials_enc, which (with dc) the app role cannot read; the app role writes
// neither table. Every change therefore runs on the worker client after the route has checked the live session and the admin role, and
// every statement names the workspace besides row-level security. The key is never returned, never logged and never shown again.
import { encrypt, decrypt } from '@/lib/whatsapp/encryption';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { auditTx } from '@/lib/payments/ledger';
import type { EmailToolErrorCode } from './config';
import { mailchimpAccount, mailchimpListHasFname, mailchimpLists, parseMailchimpKey, type MailchimpFailure, type MailchimpKey, type MailchimpList } from './mailchimp';

const STATUS: Record<EmailToolErrorCode, number> = {
  invalid_request: 400, invalid_key: 400, list_unknown: 400, not_connected: 404, unreachable: 502, unexpected_answer: 502,
};
/** A refusal a route answers with (a fixed code). */
export class EmailToolRequestError extends Error {
  readonly status: number;
  constructor(readonly code: EmailToolErrorCode) {
    super(code);
    this.name = 'EmailToolRequestError';
    this.status = STATUS[code];
  }
}

export interface EmailToolActor { accountId: string; userId: string; role: 'owner' | 'admin' | 'agent' | 'viewer' }
const tenantOf = (actor: EmailToolActor) => ({ accountId: actor.accountId, userId: actor.userId, role: actor.role });

/** A worker transaction for one workspace. No role check: the caller has done it. */
export const emailToolWorkerTx = <T>(accountId: string, work: (tx: TenantTransaction) => Promise<T>): Promise<T> =>
  withTenant({ accountId, role: 'owner' }, work, getWorkerPrisma());

const lock = (tx: TenantTransaction, accountId: string) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`email-tools:${accountId}`}, 0))`;

export interface EmailToolConnectionDto {
  connected: true;
  provider: 'mailchimp';
  status: 'active' | 'key_invalid';
  external_label: string;
  list_id: string | null;
  list_name: string | null;
  last_error_code: string | null;
  last_pushed_at: string | null;
  connected_at: string;
}

interface PublicRow {
  id: string; status: 'active' | 'key_invalid'; external_account_id: string; external_label: string; list_id: string | null; list_name: string | null;
  last_error_code: string | null; last_pushed_at: Date | null; connected_at: Date;
}

const publicRow = async (tx: TenantTransaction, accountId: string): Promise<PublicRow | null> => (await tx.$queryRaw<PublicRow[]>`
  SELECT id::text AS id, status, external_account_id, external_label, list_id, list_name, last_error_code, last_pushed_at, connected_at
  FROM email_tool_connections WHERE account_id=${accountId}::uuid AND provider='mailchimp'`)[0] ?? null;

const toDto = (row: PublicRow): EmailToolConnectionDto => ({
  connected: true, provider: 'mailchimp', status: row.status, external_label: row.external_label, list_id: row.list_id, list_name: row.list_name,
  last_error_code: row.last_error_code, last_pushed_at: row.last_pushed_at?.toISOString() ?? null, connected_at: row.connected_at.toISOString(),
});

/** The connection as an admin sees it (no key, no data centre), or null. Read with the member's own rights. */
export async function getEmailToolConnection(actor: EmailToolActor): Promise<EmailToolConnectionDto | null> {
  const row = await withTenant(tenantOf(actor), (tx) => publicRow(tx, actor.accountId));
  return row ? toDto(row) : null;
}

/** The stored key of a connection (worker role only). */
export async function storedMailchimpKey(tx: TenantTransaction, accountId: string): Promise<(MailchimpKey & { id: string }) | null> {
  const [row] = await tx.$queryRaw<{ id: string; credentials_enc: string; dc: string }[]>`
    SELECT id::text AS id, credentials_enc, dc FROM email_tool_connections WHERE account_id=${accountId}::uuid AND provider='mailchimp'`;
  if (!row) return null;
  const parsed = parseMailchimpKey(decrypt(row.credentials_enc));
  // The data centre is the stored one only when it is the key's own.
  return parsed && parsed.dc === row.dc ? { id: row.id, ...parsed } : null;
}

const failure = (status: MailchimpFailure): EmailToolRequestError =>
  new EmailToolRequestError(status === 'key_invalid' ? 'invalid_key' : status === 'retry' ? 'unreachable' : 'unexpected_answer');

/** Tests the key against Mailchimp, then stores it. Another Mailchimp account clears the chosen audience. */
export async function connectMailchimp(actor: EmailToolActor, body: unknown): Promise<EmailToolConnectionDto> {
  const raw = body && typeof body === 'object' && !Array.isArray(body) ? (body as { apiKey?: unknown }).apiKey : undefined;
  if (typeof raw !== 'string' || raw.length > 200) throw new EmailToolRequestError('invalid_request');
  const auth = parseMailchimpKey(raw);
  if (!auth) throw new EmailToolRequestError('invalid_key');
  const account = await mailchimpAccount(auth);
  if (!account.ok) throw failure(account.status);
  const sealed = encrypt(auth.key);
  const { accountId, userId } = actor;
  return emailToolWorkerTx(accountId, async (tx) => {
    await lock(tx, accountId);
    const current = await publicRow(tx, accountId);
    if (current) {
      const same = current.external_account_id === account.value.accountId;
      await tx.$executeRaw`UPDATE email_tool_connections SET credentials_enc=${sealed}, dc=${auth.dc}, external_account_id=${account.value.accountId},
          external_label=${account.value.label}, status='active', last_error_code=NULL, connected_by=${userId}::uuid, connected_at=now(),
          list_id=CASE WHEN ${same} THEN list_id END, list_name=CASE WHEN ${same} THEN list_name END,
          list_has_fname=CASE WHEN ${same} THEN list_has_fname ELSE false END
        WHERE account_id=${accountId}::uuid AND id=${current.id}::uuid`;
      await auditTx(tx, accountId, userId, 'integrations.email_tool_connect', current.id, { provider: 'mailchimp', same_account: same });
    } else {
      const [row] = await tx.$queryRaw<{ id: string }[]>`
        INSERT INTO email_tool_connections(account_id, provider, credentials_enc, dc, external_account_id, external_label, connected_by)
        VALUES(${accountId}::uuid, 'mailchimp', ${sealed}, ${auth.dc}, ${account.value.accountId}, ${account.value.label}, ${userId}::uuid)
        RETURNING id::text AS id`;
      await auditTx(tx, accountId, userId, 'integrations.email_tool_connect', row.id, { provider: 'mailchimp', same_account: false });
    }
    return toDto((await publicRow(tx, accountId))!);
  });
}

async function keyOrThrow(accountId: string): Promise<MailchimpKey & { id: string }> {
  const auth = await emailToolWorkerTx(accountId, (tx) => storedMailchimpKey(tx, accountId));
  if (!auth) throw new EmailToolRequestError('not_connected');
  return auth;
}

/** The connected account's audiences. A refused key marks the connection. */
export async function listMailchimpLists(actor: EmailToolActor): Promise<MailchimpList[]> {
  const auth = await keyOrThrow(actor.accountId);
  const lists = await mailchimpLists(auth);
  if (!lists.ok) {
    if (lists.status === 'key_invalid') await markKeyInvalid(actor.accountId, auth.id);
    throw failure(lists.status);
  }
  return lists.value;
}

/** Marks a connection whose key Mailchimp refused; an admin connects again. */
export async function markKeyInvalid(accountId: string, connectionId: string): Promise<void> {
  await emailToolWorkerTx(accountId, (tx) => tx.$executeRaw`UPDATE email_tool_connections SET status='key_invalid', last_error_code='key_invalid'
    WHERE account_id=${accountId}::uuid AND id=${connectionId}::uuid`);
}

/** The audience new leads go to: one of the account's own, checked against Mailchimp. */
export async function chooseMailchimpList(actor: EmailToolActor, body: unknown): Promise<EmailToolConnectionDto> {
  const listId = body && typeof body === 'object' && !Array.isArray(body) ? (body as { listId?: unknown }).listId : undefined;
  if (typeof listId !== 'string' || !/^[A-Za-z0-9]{1,32}$/.test(listId)) throw new EmailToolRequestError('invalid_request');
  const lists = await listMailchimpLists(actor);
  const list = lists.find((l) => l.id === listId);
  if (!list) throw new EmailToolRequestError('list_unknown');
  const auth = await keyOrThrow(actor.accountId);
  const fname = await mailchimpListHasFname(auth, list.id);
  if (!fname.ok) throw fname.status === 'list_missing' ? new EmailToolRequestError('list_unknown') : failure(fname.status);
  const { accountId, userId } = actor;
  return emailToolWorkerTx(accountId, async (tx) => {
    await lock(tx, accountId);
    const current = await publicRow(tx, accountId);
    // Reconnected to another key in between: nothing to choose for.
    if (!current || current.id !== auth.id) throw new EmailToolRequestError('not_connected');
    await tx.$executeRaw`UPDATE email_tool_connections SET list_id=${list.id}, list_name=${list.name}, list_has_fname=${fname.value}, last_error_code=NULL
      WHERE account_id=${accountId}::uuid AND id=${current.id}::uuid`;
    await auditTx(tx, accountId, userId, 'integrations.email_tool_list', current.id, { provider: 'mailchimp' });
    return toDto((await publicRow(tx, accountId))!);
  });
}

/** Deletes the key and the push log. Works while the switch is off. Members already sent stay in Mailchimp (docs/integrations/mailchimp.md). */
export async function disconnectEmailTool(actor: EmailToolActor): Promise<void> {
  const { accountId, userId } = actor;
  await emailToolWorkerTx(accountId, async (tx) => {
    await lock(tx, accountId);
    const [row] = await tx.$queryRaw<{ id: string }[]>`DELETE FROM email_tool_connections
      WHERE account_id=${accountId}::uuid AND provider='mailchimp' RETURNING id::text AS id`;
    if (row) await auditTx(tx, accountId, userId, 'integrations.email_tool_disconnect', row.id, { provider: 'mailchimp' });
  });
}

export interface EmailToolPushDto { id: string; source: 'web_form' | 'flow'; status: 'working' | 'done' | 'skipped' | 'failed'; code: string | null; created_at: string }

/** The newest 50 pushes, read with the admin's own rights (row-level security asks for an admin). */
export async function listEmailToolPushes(actor: EmailToolActor): Promise<EmailToolPushDto[]> {
  const rows = await withTenant(tenantOf(actor), (tx) => tx.$queryRaw<(Omit<EmailToolPushDto, 'created_at'> & { created_at: Date })[]>`
    SELECT id::text AS id, source, status, code, created_at FROM email_tool_pushes
    WHERE account_id=${actor.accountId}::uuid ORDER BY created_at DESC, id DESC LIMIT 50`);
  return rows.map((row) => ({ ...row, created_at: row.created_at.toISOString() }));
}
