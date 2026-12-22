/**
 * Bookings made in another app (v2.2-h): one mapped delivery into one read-only appointment, its history row and its
 * jobs, inside the caller's worker transaction.
 *
 *  - One appointment per booking: a per-connection advisory lock runs deliveries one at a time, external_booking_refs
 *    maps every id the app uses for the booking to its appointment, and appointments has UNIQUE(account_id, source_ref).
 *    A redelivery therefore writes nothing and queues nothing.
 *  - Deliveries come in any order. A cancel that arrives first leaves a ref without an appointment (a tombstone), so
 *    the late create makes nothing. A reschedule that arrives before the booking it replaces claims both ids.
 *  - A move or cancel bumps the version, so queued reminders of the old version settle as stale_version.
 *  - No slot check: the other app already took the booking, and it never blocks our own slots (availability.ts).
 *  - No Zoom meeting, intake form, attribution, feedback or rebook message.
 */
import { randomUUID } from 'node:crypto';
import { PlanLimitError, requireFeature } from '@/lib/billing/entitlements';
import type { TenantTransaction } from '@/lib/db/tenant';
import type { ExternalBooking } from '@/lib/integrations/external-bookings/booking';
import type { ExternalBookingProblem } from '@/lib/integrations/external-bookings/config';
import { APPOINTMENT_COLUMNS, getAppointment, insertEvent, takeLocks } from './booking';
import { lockKeys, sourceRefs } from './keys';
import { enqueueEvent, enqueueNotice, scheduleReminders } from './schedule-jobs';
import { deriveManageToken, manageTokenHash } from './tokens';
import type { AppointmentRow, ExternalBookingSource } from './types';

const MINUTE = 60_000;
const MAX_LENGTH_MS = 8 * 60 * MINUTE;

export interface ExternalBookingInput {
  accountId: string;
  connection: { id: string; provider: ExternalBookingSource; serviceId: string; locationId: string };
  booking: ExternalBooking;
  /** The customer, or null when there is no usable number: the booking is saved and nobody is messaged. */
  contactId: string | null;
  now: Date;
}

export interface ExternalBookingResult {
  outcome: 'created' | 'moved' | 'cancelled' | 'duplicate' | 'tombstoned' | 'skipped';
  reason?: ExternalBookingProblem;
  appointmentId?: string;
}

const skipped = (reason: ExternalBookingProblem): ExternalBookingResult => ({ outcome: 'skipped', reason });

export async function upsertExternalBooking(tx: TenantTransaction, input: ExternalBookingInput): Promise<ExternalBookingResult> {
  const { accountId, connection, booking, now } = input;
  await takeLocks(tx, [lockKeys.externalConnection(accountId, connection.id)]);

  const refs = await tx.$queryRaw<{ external_id: string; appointment_id: string | null }[]>`
    SELECT external_id, appointment_id::text AS appointment_id FROM external_booking_refs
    WHERE account_id=${accountId}::uuid AND connection_id=${connection.id}::uuid
      AND external_id = ANY(${[booking.externalId, booking.previousExternalId ?? booking.externalId]}::text[])`;
  const ref = refs.find((r) => r.external_id === booking.externalId);
  const previousRef = booking.previousExternalId ? refs.find((r) => r.external_id === booking.previousExternalId) : undefined;
  const confirmed = async (id: string | null | undefined) => {
    const row = id ? await getAppointment(tx, accountId, id, true) : null;
    return row?.status === 'confirmed' ? row : null;
  };
  const saveRef = (externalId: string, appointmentId: string | null) => tx.$executeRaw`
    INSERT INTO external_booking_refs(account_id,connection_id,external_id,appointment_id,cancelled_at)
    VALUES(${accountId}::uuid,${connection.id}::uuid,${externalId},${appointmentId}::uuid,${appointmentId ? null : now}::timestamptz)
    ON CONFLICT DO NOTHING`;
  const cancel = async (row: AppointmentRow): Promise<ExternalBookingResult> => {
    const version = row.version + 1;
    await tx.$executeRaw`UPDATE appointments SET status='cancelled', cancel_reason='other', version=${version}, updated_at=now()
      WHERE account_id=${accountId}::uuid AND id=${row.id}::uuid`;
    await insertEvent(tx, { appointmentId: row.id, version, kind: 'cancelled', actor: 'system', oldStartAt: row.start_at, detail: connection.provider });
    await enqueueEvent(tx, accountId, row.id, version, 'cancelled');
    if (row.contact_id && row.start_at > now) await enqueueNotice(tx, accountId, row.id, version, 'cancelled');
    await tx.$executeRaw`UPDATE external_booking_refs SET cancelled_at=${now}
      WHERE account_id=${accountId}::uuid AND connection_id=${connection.id}::uuid AND external_id=${booking.externalId}`;
    return { outcome: 'cancelled', appointmentId: row.id };
  };

  if (booking.kind === 'cancelled') {
    if (!ref) {
      await saveRef(booking.externalId, null);
      return { outcome: 'tombstoned' };
    }
    // Moved in the app, not cancelled: the new booking's own delivery moves our appointment.
    const row = booking.rescheduled ? null : await confirmed(ref.appointment_id);
    return row ? cancel(row) : { outcome: 'duplicate' };
  }

  if (ref && !ref.appointment_id) {
    // Cancelled before this delivery came. If it replaced a booking we hold, that one is over too.
    const replaced = await confirmed(previousRef?.appointment_id);
    return replaced ? cancel(replaced) : { outcome: 'duplicate' };
  }
  // A Calendly booking never changes its time under one id, so this is a (late) redelivery and must not move it back.
  if (ref && booking.kind === 'booked') return { outcome: 'duplicate', appointmentId: ref.appointment_id as string };

  const known = await confirmed(ref ? ref.appointment_id : previousRef?.appointment_id);
  if (ref && !known) return { outcome: 'duplicate' };
  const { startAt } = booking;
  if (!startAt) return skipped('no_time');

  if (known) {
    const endAt = booking.endAt ?? new Date(startAt.getTime() + known.end_at.getTime() - known.start_at.getTime());
    if (!validLength(startAt, endAt)) return skipped('bad_time');
    if (!ref) await saveRef(booking.externalId, known.id);
    const timeChanged = startAt.getTime() !== known.start_at.getTime();
    if (!timeChanged && endAt.getTime() === known.end_at.getTime()) return { outcome: 'duplicate', appointmentId: known.id };
    const version = known.version + 1;
    await tx.$executeRaw`UPDATE appointments SET start_at=${startAt}, end_at=${endAt},
        meeting_url=COALESCE(${booking.meetingUrl}, meeting_url), version=${version}, updated_at=now()
      WHERE account_id=${accountId}::uuid AND id=${known.id}::uuid`;
    await insertEvent(tx, { appointmentId: known.id, version, kind: 'rescheduled', actor: 'system', oldStartAt: known.start_at, newStartAt: startAt,
      detail: connection.provider });
    await enqueueEvent(tx, accountId, known.id, version, 'rescheduled');
    if (known.contact_id && startAt > now) {
      if (timeChanged) await enqueueNotice(tx, accountId, known.id, version, 'rescheduled', startAt);
      await scheduleReminders(tx, accountId, { id: known.id, version, start_at: startAt }, now);
    }
    return { outcome: 'moved', appointmentId: known.id };
  }

  // A new booking. Moves and cancels above stay open on a locked plan, so a customer already booked is never told a wrong time.
  try {
    await requireFeature(tx, accountId, 'appointments');
  } catch (error) {
    if (error instanceof PlanLimitError) return skipped('plan_locked');
    throw error;
  }
  const [target] = await tx.$queryRaw<{ name: string; duration_minutes: number; timezone: string }[]>`
    SELECT s.name, s.duration_minutes, l.timezone FROM appointment_services s
    JOIN appointment_locations l ON l.account_id=s.account_id AND l.id=${connection.locationId}::uuid AND l.archived_at IS NULL
    WHERE s.account_id=${accountId}::uuid AND s.id=${connection.serviceId}::uuid AND s.archived_at IS NULL`;
  if (!target) return skipped('target_missing');
  const endAt = booking.endAt ?? new Date(startAt.getTime() + target.duration_minutes * MINUTE);
  if (!validLength(startAt, endAt)) return skipped('bad_time');

  const id = randomUUID();
  const [created] = await tx.$queryRawUnsafe<AppointmentRow[]>(
    `INSERT INTO appointments(id,contact_id,service_id,staff_id,location_id,start_at,end_at,timezone,status,source,source_ref,confirmed_at,
       service_name,meeting_url,manage_token_hash,payment_status)
     VALUES($1::uuid,$2::uuid,$3::uuid,NULL,$4::uuid,$5,$6,$7,'confirmed',$8,$9,$10,$11,$12,$13,'none')
     ON CONFLICT (account_id, source_ref) DO NOTHING RETURNING ${APPOINTMENT_COLUMNS}`,
    id, input.contactId, connection.serviceId, connection.locationId, startAt, endAt, target.timezone, connection.provider,
    sourceRefs.external(connection.id, booking.externalId), now, (booking.serviceName || target.name).slice(0, 120), booking.meetingUrl,
    manageTokenHash(deriveManageToken(id, 1)));
  if (!created) return { outcome: 'duplicate' };
  await saveRef(booking.externalId, id);
  // The booking this one replaces was never seen here: its own late delivery must not make a second appointment.
  if (booking.previousExternalId) await saveRef(booking.previousExternalId, id);
  await insertEvent(tx, { appointmentId: id, version: 1, kind: 'confirmed', actor: 'system', newStartAt: startAt, detail: connection.provider });
  await enqueueEvent(tx, accountId, id, 1, 'confirmed');
  if (input.contactId && startAt > now) {
    await enqueueNotice(tx, accountId, id, 1, 'confirmation', startAt);
    await scheduleReminders(tx, accountId, { id, version: 1, start_at: startAt }, now);
  }
  return { outcome: 'created', appointmentId: id };
}

function validLength(startAt: Date, endAt: Date): boolean {
  const length = endAt.getTime() - startAt.getTime();
  return length > 0 && length <= MAX_LENGTH_MS;
}
