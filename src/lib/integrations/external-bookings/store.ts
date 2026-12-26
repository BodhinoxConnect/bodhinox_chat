// Connected booking apps: settings storage (admin, under tenant RLS). Raw SQL with explicit columns: the app role may
// not read token_hash or signing_key_enc. Every change writes one audit row (ids only).
import { randomBytes, randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';

import { requireFeature } from '@/lib/billing/entitlements';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { generateHookToken } from '@/lib/integrations/incoming-hooks/token';
import { encrypt } from '@/lib/whatsapp/encryption';
import { CalendlyConnectError, createCalendlySubscription, deleteCalendlySubscription } from './calendly-api';
import {
  EXTERNAL_BOOKING_PROVIDERS, MAX_CONNECTIONS, type ConnectionErrorCode, type ExternalBookingProblem, type ExternalBookingProvider,
} from './config';

export class BookingConnectionInputError extends Error {
  constructor(readonly code: Exclude<ConnectionErrorCode, `calendly_${string}`>) {
    super(code);
    this.name = 'BookingConnectionInputError';
  }
}

export interface BookingConnection {
  id: string;
  provider: ExternalBookingProvider;
  name: string;
  token_prefix: string;
  enabled: boolean;
  service_id: string;
  location_id: string;
  default_country_code: string | null;
  phone_field: string | null;
  calendly_scope: 'organization' | 'user' | null;
  created_at: string;
  updated_at: string;
  last_received_at: string | null;
  last_saved_at: string | null;
  last_problem: ExternalBookingProblem | null;
  last_problem_at: string | null;
}

/** An admin's live tenant identity. */
export type ConnectionActor = TenantContext & { userId: string };

const COLUMNS = Prisma.raw(`id::text AS id, provider, name, token_prefix, enabled, service_id::text AS service_id, location_id::text AS location_id,
  default_country_code, phone_field, calendly_scope, created_at, updated_at, last_received_at, last_saved_at, last_problem, last_problem_at`);

type DateKey = 'created_at' | 'updated_at' | 'last_received_at' | 'last_saved_at' | 'last_problem_at';
type RawConnection = Omit<BookingConnection, DateKey> & { created_at: Date; updated_at: Date } & Record<Exclude<DateKey, 'created_at' | 'updated_at'>, Date | null>;
const toConnection = (row: RawConnection): BookingConnection => ({
  ...row,
  created_at: row.created_at.toISOString(),
  updated_at: row.updated_at.toISOString(),
  last_received_at: row.last_received_at?.toISOString() ?? null,
  last_saved_at: row.last_saved_at?.toISOString() ?? null,
  last_problem_at: row.last_problem_at?.toISOString() ?? null,
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const blank = (v: unknown) => v === undefined || v === null || v === '';

type Settings = Pick<BookingConnection, 'name' | 'enabled' | 'service_id' | 'location_id' | 'default_country_code' | 'phone_field'>;

/** Validates the settings; another workspace's or an archived service or location reads as "not found". */
async function validate(tx: TenantTransaction, accountId: string, b: Record<string, unknown>): Promise<Settings> {
  const name = typeof b.name === 'string' ? b.name.replaceAll('\0', '').trim() : '';
  if (!name || name.length > 80) throw new BookingConnectionInputError('invalid_name');
  const country = blank(b.default_country_code) ? null : b.default_country_code;
  if (country !== null && (typeof country !== 'string' || !/^[1-9][0-9]{0,2}$/.test(country))) throw new BookingConnectionInputError('invalid_country_code');
  const rawField = blank(b.phone_field) ? null : b.phone_field;
  const phoneField = typeof rawField === 'string' ? rawField.replaceAll('\0', '').trim() || null : rawField;
  if (phoneField !== null && (typeof phoneField !== 'string' || phoneField.length > 120)) throw new BookingConnectionInputError('invalid_phone_field');
  const found = async (table: 'appointment_services' | 'appointment_locations', id: unknown): Promise<string | null> => {
    if (typeof id !== 'string' || !UUID.test(id)) return null;
    const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM ${Prisma.raw(table)}
      WHERE account_id=${accountId}::uuid AND id=${id}::uuid AND archived_at IS NULL`;
    return rows[0]?.id ?? null;
  };
  const serviceId = await found('appointment_services', b.service_id);
  if (!serviceId) throw new BookingConnectionInputError('service_not_found');
  const locationId = await found('appointment_locations', b.location_id);
  if (!locationId) throw new BookingConnectionInputError('location_not_found');
  return { name, enabled: b.enabled !== false, service_id: serviceId, location_id: locationId, default_country_code: country, phone_field: phoneField };
}

async function requireRoom(tx: TenantTransaction, accountId: string): Promise<void> {
  const [count] = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM external_booking_connections WHERE account_id=${accountId}::uuid`;
  if ((count?.n ?? 0) >= MAX_CONNECTIONS) throw new BookingConnectionInputError('connection_limit');
}

/**
 * Two connections that receive the same Calendly bookings would save each one twice and message the customer twice. A
 * connection that is switched off counts too: it still moves and cancels what it saved.
 */
async function requireUncovered(tx: TenantTransaction, accountId: string, made: Awaited<ReturnType<typeof createCalendlySubscription>>): Promise<void> {
  const [same] = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM external_booking_connections
    WHERE account_id=${accountId}::uuid AND calendly_organization_uri=${made.organization}
      AND (${made.scope}::text='organization' OR calendly_scope='organization' OR calendly_user_uri=${made.user}) LIMIT 1`;
  if (same) throw new CalendlyConnectError('calendly_connected');
}

async function audit(tx: TenantTransaction, actor: ConnectionActor, action: string, id: string): Promise<void> {
  await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
    VALUES(${actor.accountId}::uuid,${actor.userId}::uuid,${action},${id},'{}'::jsonb)`;
}

/** The address the booking app posts to. It holds the token, so never log it. */
export function callbackUrl(provider: ExternalBookingProvider, token: string): string {
  const base = process.env.APP_URL || process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000';
  return `${new URL(base).origin}/api/hooks/bookings/${provider === 'calendly' ? 'calendly' : 'zoho'}/${token}`;
}

export async function listConnections(tx: TenantTransaction, accountId: string): Promise<BookingConnection[]> {
  const rows = await tx.$queryRaw<RawConnection[]>`SELECT ${COLUMNS} FROM external_booking_connections
    WHERE account_id=${accountId}::uuid ORDER BY created_at, id`;
  return rows.map(toConnection);
}

/**
 * Connects a booking app. Calendly: the subscription is made first (outside any transaction) with the owner's token,
 * which is then forgotten; if our row cannot be saved, the subscription is removed again. Zoho Bookings: the address
 * is returned once, for the owner to paste into Zoho.
 */
export async function createConnection(actor: ConnectionActor, input: Record<string, unknown>): Promise<{ connection: BookingConnection; url: string | null }> {
  const { accountId } = actor;
  const provider = input.provider as ExternalBookingProvider;
  if (!EXTERNAL_BOOKING_PROVIDERS.includes(provider)) throw new BookingConnectionInputError('invalid_provider');
  // Everything we can refuse ourselves is refused before Calendly is asked to do anything.
  await withTenant(actor, async (tx) => {
    await requireFeature(tx, accountId, 'appointments');
    await validate(tx, accountId, input);
    await requireRoom(tx, accountId);
  });
  const token = generateHookToken();
  const url = callbackUrl(provider, token.plaintext);

  let accessToken = '';
  let signingKey: string | null = null;
  let subscription: Awaited<ReturnType<typeof createCalendlySubscription>> | null = null;
  if (provider === 'calendly') {
    accessToken = typeof input.access_token === 'string' ? input.access_token.trim() : '';
    if (!/^[\x21-\x7e]{20,2000}$/.test(accessToken)) throw new CalendlyConnectError('calendly_token_invalid');
    signingKey = randomBytes(32).toString('hex');
    subscription = await createCalendlySubscription({ accessToken, callbackUrl: url, signingKey });
  }
  try {
    const connection = await withTenant(actor, async (tx) => {
      const c = await validate(tx, accountId, input);
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`external_booking_connections:${accountId}`}))`;
      await requireRoom(tx, accountId);
      if (subscription) await requireUncovered(tx, accountId, subscription);
      const id = randomUUID();
      const rows = await tx.$queryRaw<RawConnection[]>`INSERT INTO external_booking_connections(id,account_id,provider,name,token_hash,token_prefix,
          service_id,location_id,default_country_code,phone_field,signing_key_enc,calendly_scope,calendly_subscription_uri,
          calendly_organization_uri,calendly_user_uri,created_by)
        VALUES(${id}::uuid,${accountId}::uuid,${provider},${c.name},${token.hash},${token.prefix},${c.service_id}::uuid,${c.location_id}::uuid,
          ${c.default_country_code},${c.phone_field},${signingKey ? encrypt(signingKey) : null},${subscription?.scope ?? null},
          ${subscription?.subscriptionUri ?? null},${subscription?.organization ?? null},${subscription?.user ?? null},${actor.userId}::uuid)
        RETURNING ${COLUMNS}`;
      await audit(tx, actor, 'external_booking_connection.created', id);
      return toConnection(rows[0]);
    });
    return { connection, url: provider === 'zoho_bookings' ? url : null };
  } catch (error) {
    if (subscription?.subscriptionUri) await deleteCalendlySubscription(accessToken, subscription.subscriptionUri);
    throw error;
  }
}

/** Changes the given settings; null when the connection is not this workspace's. */
export async function updateConnection(tx: TenantTransaction, actor: ConnectionActor, id: string, patch: Record<string, unknown>): Promise<BookingConnection | null> {
  const { accountId } = actor;
  // Locked until the end of this change: every column is written back, so a concurrent edit must be read, not undone.
  const [current] = await tx.$queryRaw<RawConnection[]>`SELECT ${COLUMNS} FROM external_booking_connections
    WHERE account_id=${accountId}::uuid AND id=${id}::uuid FOR UPDATE`;
  if (!current) return null;
  // Switching off must work even when the service or location is gone, so a lone switch is not validated further.
  const onlySwitch = Object.keys(patch).length === 1 && typeof patch.enabled === 'boolean';
  // On a locked plan only switching off is left, as with the other appointment settings.
  if (!(onlySwitch && patch.enabled === false)) await requireFeature(tx, accountId, 'appointments');
  const c: Settings = onlySwitch ? { ...toConnection(current), enabled: patch.enabled as boolean }
    : await validate(tx, accountId, { ...current, ...patch });
  const rows = await tx.$queryRaw<RawConnection[]>`UPDATE external_booking_connections SET name=${c.name}, enabled=${c.enabled},
      service_id=${c.service_id}::uuid, location_id=${c.location_id}::uuid, default_country_code=${c.default_country_code},
      phone_field=${c.phone_field}, updated_at=now()
    WHERE account_id=${accountId}::uuid AND id=${id}::uuid RETURNING ${COLUMNS}`;
  if (!rows[0]) return null;
  await audit(tx, actor, 'external_booking_connection.updated', id);
  return toConnection(rows[0]);
}

/** Removes a connection and its ids. Appointments already saved stay; Calendly's next delivery gets 410 and it stops. */
export async function deleteConnection(tx: TenantTransaction, actor: ConnectionActor, id: string): Promise<boolean> {
  const removed = await tx.$executeRaw`DELETE FROM external_booking_connections WHERE account_id=${actor.accountId}::uuid AND id=${id}::uuid`;
  if (!removed) return false;
  await audit(tx, actor, 'external_booking_connection.deleted', id);
  return true;
}
