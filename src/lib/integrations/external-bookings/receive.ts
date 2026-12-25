// Bookings from Calendly and Zoho Bookings: what the public route does with one verified delivery. The appointment,
// its history row and its jobs commit together before the route answers 200. The posted body, the phone number and the
// name are never stored by this feature (the customer becomes an ordinary contact) and never logged.
import { newBookingTarget, upsertExternalBooking, type ExternalBookingResult } from '@/lib/appointments/external';
import { ContactError, findOrCreateContact, resolveAuditUserId } from '@/lib/api/v1/contacts';
import { PlanLimitError } from '@/lib/billing/entitlements';
import { createAdminClient } from '@/lib/data/admin';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { hashHookToken } from '@/lib/integrations/incoming-hooks/token';
import { assertLiveEffects } from '@/lib/runtime/dry-run-guard';
import { decrypt } from '@/lib/whatsapp/encryption';
import type { ExternalBooking } from './booking';
import { externalBookingsEnabled, type ExternalBookingProblem, type ExternalBookingProvider } from './config';

export interface ResolvedConnection { connectionId: string; accountId: string; provider: ExternalBookingProvider; enabled: boolean; hourlyCap: number }

/** The connection an address names (disabled ones too), or null. */
export async function resolveConnectionByToken(token: string): Promise<ResolvedConnection | null> {
  const [row] = await getWorkerPrisma().$queryRaw<{ connection_id: string; account_id: string; provider: ExternalBookingProvider;
    enabled: boolean; hourly_cap: number }[]>`
    SELECT connection_id::text AS connection_id, account_id::text AS account_id, provider, enabled, hourly_cap
    FROM resolve_external_booking_connection(${hashHookToken(token)})`;
  return row ? { connectionId: row.connection_id, accountId: row.account_id, provider: row.provider, enabled: row.enabled, hourlyCap: row.hourly_cap } : null;
}

const asWorker = <T>(accountId: string, work: (tx: TenantTransaction) => Promise<T>) =>
  withTenant({ accountId, role: 'owner' }, work, getWorkerPrisma());

export interface DeliverySettings { signingKey: string | null; phoneField: string | null; defaultCountryCode: string | null }

/** What reading a delivery needs: Calendly's signing key (decrypted here only) and where the phone number is. */
export async function loadDeliverySettings(accountId: string, connectionId: string): Promise<DeliverySettings | null> {
  const [row] = await asWorker(accountId, (tx) => tx.$queryRaw<{ signing_key_enc: string | null; phone_field: string | null;
    default_country_code: string | null }[]>`
    SELECT signing_key_enc, phone_field, default_country_code FROM external_booking_connections
    WHERE account_id=${accountId}::uuid AND id=${connectionId}::uuid`);
  return row ? { signingKey: row.signing_key_enc ? decrypt(row.signing_key_enc) : null, phoneField: row.phone_field,
    defaultCountryCode: row.default_country_code } : null;
}

/** To the minute is enough for "last received", and a burst does not rewrite one row hundreds of times. */
async function touch(tx: TenantTransaction, accountId: string, connectionId: string, result: { saved: boolean; problem: ExternalBookingProblem | null }) {
  await tx.$executeRaw`UPDATE external_booking_connections SET
      last_received_at = CASE WHEN last_received_at IS NULL OR last_received_at < now() - interval '1 minute' THEN now() ELSE last_received_at END,
      last_saved_at = CASE WHEN ${result.saved} THEN now() ELSE last_saved_at END,
      last_problem = COALESCE(${result.problem}, last_problem),
      last_problem_at = CASE WHEN ${result.problem}::text IS NULL THEN last_problem_at ELSE now() END
    WHERE account_id=${accountId}::uuid AND id=${connectionId}::uuid
      AND (${result.saved} OR ${result.problem}::text IS NOT NULL OR last_received_at IS NULL OR last_received_at < now() - interval '1 minute')`;
}

/** A delivery that could not be read as a booking: the reason code is all that is kept. */
export async function recordProblem(accountId: string, connectionId: string, problem: ExternalBookingProblem): Promise<void> {
  assertLiveEffects('job');
  await asWorker(accountId, (tx) => touch(tx, accountId, connectionId, { saved: false, problem }));
}

/** The customer of a new booking. No usable number, or a full contact plan: the booking is saved without one. */
async function contactFor(accountId: string, booking: ExternalBooking): Promise<{ contactId: string | null; problem: ExternalBookingProblem | null }> {
  if (!booking.phoneDigits) return { contactId: null, problem: booking.phoneGiven ? 'invalid_phone' : 'no_phone' };
  const db = createAdminClient({ accountId, role: 'owner' });
  try {
    const { id } = await findOrCreateContact(db, accountId, await resolveAuditUserId(db, accountId),
      { phone: `+${booking.phoneDigits}`, name: booking.name, email: booking.email }, { enforceLimit: true });
    return { contactId: id, problem: null };
  } catch (error) {
    if (error instanceof PlanLimitError) return { contactId: null, problem: 'contact_limit' };
    if (error instanceof ContactError && error.status === 400) return { contactId: null, problem: 'invalid_phone' };
    throw error;
  }
}

export async function processExternalBooking(input: { accountId: string; connectionId: string; booking: ExternalBooking; now?: Date }):
Promise<ExternalBookingResult | { outcome: 'off' | 'gone' }> {
  assertLiveEffects('job');
  if (!externalBookingsEnabled()) return { outcome: 'off' };
  const { accountId, connectionId, booking } = input;
  const now = input.now ?? new Date();
  const found = await asWorker(accountId, async (tx) => {
    const [row] = await tx.$queryRaw<{ provider: ExternalBookingProvider; service_id: string; location_id: string; enabled: boolean; known: boolean }[]>`
    SELECT c.provider, c.enabled, c.service_id::text AS service_id, c.location_id::text AS location_id,
      EXISTS (SELECT 1 FROM external_booking_refs r
        LEFT JOIN appointments a ON a.account_id=r.account_id AND a.id=r.appointment_id
        WHERE r.account_id=c.account_id AND r.connection_id=c.id
          AND (r.external_id = ${booking.externalId} OR (r.external_id = ${booking.previousExternalId}::text AND a.status='confirmed'))) AS known
    FROM external_booking_connections c WHERE c.account_id=${accountId}::uuid AND c.id=${connectionId}::uuid`;
    if (!row) return null;
    const connection = { id: connectionId, provider: row.provider, serviceId: row.service_id, locationId: row.location_id, enabled: row.enabled };
    // A contact only for a new booking that can be saved.
    const needsContact = booking.kind !== 'cancelled' && !row.known && row.enabled && booking.startAt !== null
      && !('problem' in await newBookingTarget(tx, { accountId, connection, booking }, booking.startAt));
    return { connection, needsContact };
  });
  if (!found) return { outcome: 'gone' };
  const { connection } = found;
  // Contact work runs outside the booking's transaction.
  let customer = found.needsContact ? await contactFor(accountId, booking) : null;
  const save = () => asWorker(accountId, async (tx) => {
    const result = await upsertExternalBooking(tx, { accountId, booking, contactId: customer?.contactId, now, connection });
    if (result.outcome === 'ignored' || result.outcome === 'needs_contact') return result;
    await touch(tx, accountId, connectionId, {
      saved: ['created', 'moved', 'cancelled'].includes(result.outcome),
      problem: result.reason ?? (result.outcome === 'created' ? customer?.problem ?? null : null),
    });
    return result;
  });
  const result = await save();
  if (result.outcome !== 'needs_contact') return result;
  // The booking it replaces stopped being confirmed after the look above, so this is a new booking after all.
  customer = await contactFor(accountId, booking);
  return save();
}
