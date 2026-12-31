// v2.3-a: a workspace's own SMS provider account: connect with an API key, change its settings, remove it.
//
// The key is stored encrypted in sms_connections.credentials_enc, which the app role cannot read; the app role writes nothing there. Every
// change therefore runs on the worker client after the route has checked the live session and the admin role, and every statement names the
// workspace besides row-level security. The key is never returned, never logged and never shown again.
import { requireFeature } from '@/lib/billing/entitlements';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { auditTx } from '@/lib/payments/ledger';
import { decrypt, encrypt } from '@/lib/whatsapp/encryption';
import { SMS_DAILY_LIMIT_DEFAULT, SMS_DAILY_LIMIT_MAX } from './config';
import { SmsRequestError } from './errors';
import { exotel } from './providers/exotel';
import { SMS_REGIONS, type SmsAdapter, type SmsCredentials, type SmsProvider, type SmsRegion } from './types';

export interface SmsActor { accountId: string; userId: string; role: 'owner' | 'admin' | 'agent' | 'viewer' }
export const smsTenant = (actor: SmsActor) => ({ accountId: actor.accountId, userId: actor.userId, role: actor.role });

const ADAPTERS: Record<SmsProvider, SmsAdapter> = { exotel };
export const smsAdapter = (provider: SmsProvider): SmsAdapter => ADAPTERS[provider];

/** A worker transaction for one workspace. No role check: the caller has done it. */
export const smsWorkerTx = <T>(accountId: string, work: (tx: TenantTransaction) => Promise<T>): Promise<T> =>
  withTenant({ accountId, role: 'owner' }, work, getWorkerPrisma());

/** One change of the connection, and one count against the daily limit, at a time per workspace. */
export const lockSms = (tx: TenantTransaction, accountId: string) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`sms:${accountId}`}, 0))`;

interface Row {
  id: string; provider: SmsProvider; status: 'active' | 'key_invalid'; account_sid: string; region: SmsRegion; dlt_entity_id: string; daily_limit: number;
  last_error_code: string | null; last_sent_at: Date | null; connected_at: Date;
}
export type SmsConnectionDto = Omit<Row, 'id' | 'last_sent_at' | 'connected_at'> & { last_sent_at: string | null; connected_at: string };

const publicRow = async (tx: TenantTransaction, accountId: string): Promise<Row | null> => (await tx.$queryRaw<Row[]>`
  SELECT id::text AS id, provider, status, account_sid, region, dlt_entity_id, daily_limit, last_error_code, last_sent_at, connected_at
  FROM sms_connections WHERE account_id=${accountId}::uuid`)[0] ?? null;

function toDto({ provider, status, account_sid, region, dlt_entity_id, daily_limit, last_error_code, last_sent_at, connected_at }: Row): SmsConnectionDto {
  return { provider, status, account_sid, region, dlt_entity_id, daily_limit, last_error_code, last_sent_at: last_sent_at?.toISOString() ?? null,
    connected_at: connected_at.toISOString() };
}

/** The connection as an admin sees it (no key), or null. Read with the member's own rights. */
export async function getSmsConnection(actor: SmsActor): Promise<SmsConnectionDto | null> {
  const row = await withTenant(smsTenant(actor), (tx) => publicRow(tx, actor.accountId));
  return row && toDto(row);
}

export interface StoredSmsConnection { id: string; provider: SmsProvider; status: 'active' | 'key_invalid'; entityId: string; dailyLimit: number; credentials: SmsCredentials }

/** The connection with its key (worker role only). */
export async function storedSmsConnection(tx: TenantTransaction, accountId: string): Promise<StoredSmsConnection | null> {
  const [row] = await tx.$queryRaw<(Row & { credentials_enc: string })[]>`
    SELECT id::text AS id, provider, status, account_sid, region, dlt_entity_id, daily_limit, credentials_enc FROM sms_connections WHERE account_id=${accountId}::uuid`;
  if (!row) return null;
  const key = JSON.parse(decrypt(row.credentials_enc)) as { apiKey: string; apiToken: string };
  return { id: row.id, provider: row.provider, status: row.status, entityId: row.dlt_entity_id, dailyLimit: row.daily_limit,
    credentials: { accountSid: row.account_sid, region: row.region, apiKey: key.apiKey, apiToken: key.apiToken } };
}

export const smsBodyObject = (body: unknown): Record<string, unknown> => {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new SmsRequestError('invalid_request');
  return body as Record<string, unknown>;
};
const matching = (value: unknown, pattern: RegExp): string => {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!pattern.test(text)) throw new SmsRequestError('invalid_request');
  return text;
};

/**
 * Connects, or changes the connection. A key is tested with the provider before it is stored. Without a key only the DLT entity id and the
 * daily limit of the present connection change. The row keeps its id, so reports of earlier SMS still find it.
 */
export async function saveSmsConnection(actor: SmsActor, body: unknown): Promise<SmsConnectionDto> {
  const input = smsBodyObject(body);
  const { accountId, userId } = actor;
  if (input.provider !== undefined && input.provider !== 'exotel') throw new SmsRequestError('invalid_request');
  const entityId = matching(input.dlt_entity_id, /^[0-9]{10,25}$/);
  const limit = input.daily_limit;
  if (limit !== undefined && (!Number.isInteger(limit) || (limit as number) < 1 || (limit as number) > SMS_DAILY_LIMIT_MAX)) throw new SmsRequestError('invalid_request');
  await withTenant(smsTenant(actor), (tx) => requireFeature(tx, accountId, 'sms'));

  let credentials: SmsCredentials | null = null;
  if (input.api_key !== undefined || input.api_token !== undefined) {
    const accountSid = matching(input.account_sid, /^[A-Za-z0-9_-]{2,64}$/);
    if (!(SMS_REGIONS as readonly unknown[]).includes(input.region)) throw new SmsRequestError('invalid_request');
    const secret = (value: unknown) => {
      const text = typeof value === 'string' ? value.trim() : '';
      if (!/^[A-Za-z0-9]{8,200}$/.test(text)) throw new SmsRequestError('invalid_key');
      return text;
    };
    credentials = { accountSid, region: input.region as SmsRegion, apiKey: secret(input.api_key), apiToken: secret(input.api_token) };
    const result = await smsAdapter('exotel').check(credentials);
    if (result !== 'ok') throw new SmsRequestError(result);
  }
  const sealed = credentials && encrypt(JSON.stringify({ apiKey: credentials.apiKey, apiToken: credentials.apiToken }));
  return smsWorkerTx(accountId, async (tx) => {
    await lockSms(tx, accountId);
    if (credentials) await tx.$executeRaw`
      INSERT INTO sms_connections(account_id, provider, credentials_enc, account_sid, region, dlt_entity_id, daily_limit, connected_by)
      VALUES(${accountId}::uuid, 'exotel', ${sealed}, ${credentials.accountSid}, ${credentials.region}, ${entityId},
        ${(limit as number | undefined) ?? SMS_DAILY_LIMIT_DEFAULT}, ${userId}::uuid)
      ON CONFLICT (account_id) DO UPDATE SET credentials_enc=EXCLUDED.credentials_enc, account_sid=EXCLUDED.account_sid, region=EXCLUDED.region,
        dlt_entity_id=EXCLUDED.dlt_entity_id, daily_limit=COALESCE(${limit ?? null}::int, sms_connections.daily_limit), status='active',
        last_error_code=NULL, connected_by=EXCLUDED.connected_by, connected_at=now()`;
    else await tx.$executeRaw`UPDATE sms_connections SET dlt_entity_id=${entityId}, daily_limit=COALESCE(${limit ?? null}::int, daily_limit)
      WHERE account_id=${accountId}::uuid`;
    const row = await publicRow(tx, accountId);
    if (!row) throw new SmsRequestError('not_connected');
    await auditTx(tx, accountId, userId, credentials ? 'sms.connect' : 'sms.connection_update', row.id, { provider: row.provider });
    return toDto(row);
  });
}

/** Deletes the key. Works while the switch is off. Senders, templates and the list of sent SMS stay. */
export async function removeSmsConnection({ accountId, userId }: SmsActor): Promise<void> {
  await smsWorkerTx(accountId, async (tx) => {
    await lockSms(tx, accountId);
    const [row] = await tx.$queryRaw<{ id: string }[]>`DELETE FROM sms_connections WHERE account_id=${accountId}::uuid RETURNING id::text AS id`;
    if (row) await auditTx(tx, accountId, userId, 'sms.disconnect', row.id, { provider: 'exotel' });
  });
}
