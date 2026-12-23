/**
 * Bookings made in another app (v2.2-h): one mapped delivery into one read-only appointment, its history row and its
 * jobs, inside the caller's worker transaction.
 *
 *  - One appointment per booking: a per-connection advisory lock runs deliveries one at a time, external_booking_refs
 *    maps every id the app uses for the booking to its appointment, and appointments has UNIQUE(account_id, source_ref).
 *    A redelivery therefore writes nothing and queues nothing.
 *  - Deliveries come in any order. A cancel that arrives first leaves a ref without an appointment (a tombstone), so
 *    the late create makes nothing. A reschedule that arrives before the booking it replaces claims both ids; when a
 *    chain of them arrives backwards, the appointment left at the older time is retired without telling the customer.
 *  - A connection that is switched off makes no new appointment, but the ones it made still move and cancel.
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
  connection: { id: string; provider: ExternalBookingSource; serviceId: string; locationId: string; enabled: boolean };
  booking: ExternalBooking;
  /**
   * The customer, or null when there is no usable number: the booking is saved and nobody is messaged. Undefined: not
   * looked up, so a new booking is not saved and the answer is needs_contact.
   */
  contactId: string | null | undefined;
  now: Date;
}

export interface ExternalBookingResult {
  outcome: 'created' | 'moved' | 'cancelled' | 'duplicate' | 'tombstoned' | 'skipped' | 'ignored' | 'needs_contact';
  reason?: ExternalBookingProblem;
  appointmentId?: string;
}

const skipped = (reason: ExternalBookingProblem): ExternalBookingResult => ({ outcome: 'skipped', reason });

/** Where and until when a new booking would be saved, or why it cannot be. Also asked before a contact is made for it. */
export async function newBookingTarget(tx: TenantTransaction, input: Pick<ExternalBookingInput, 'accountId' | 'connection' | 'booking'>, startAt: Date):
Promise<{ problem: ExternalBookingProblem } | { name: string; timezone: string; endAt: Date }> {
  const { accountId, connection, booking } = input;
  try {
    await requireFeature(tx, accountId, 'appointments');
  } catch (error) {
    if (error instanceof PlanLimitError) return { problem: 'plan_locked' };
    throw error;
  }
  const [target] = await tx.$queryRaw<{ name: string; duration_minutes: number; timezone: string }[]>`
    SELECT s.name, s.duration_minutes, l.timezone FROM appointment_services s
    JOIN appointment_locations l ON l.account_id=s.account_id AND l.id=${connection.locationId}::uuid AND l.archived_at IS NULL
    WHERE s.account_id=${accountId}::uuid AND s.id=${connection.serviceId}::uuid AND s.archived_at IS NULL`;
  if (!target) return { problem: 'target_missing' };
  const endAt = booking.endAt ?? new Date(startAt.getTime() + target.duration_minutes * MINUTE);
  return validLength(startAt, endAt) ? { name: target.name, timezone: target.timezone, endAt } : { problem: 'bad_time' };
}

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
  /** `notify` false: the customer still has the booking, at the time of another appointment here. */
  const cancel = async (row: AppointmentRow, notify = true): Promise<ExternalBookingResult> => {
    const version = row.version + 1;
    await tx.$executeRaw`UPDATE appointments SET status='cancelled', cancel_reason='other', version=${version}, updated_at=now()
      WHERE account_id=${accountId}::uuid AND id=${row.id}::uuid`;
    await insertEvent(tx, { appointmentId: row.id, version, kind: 'cancelled', actor: 'system', oldStartAt: row.start_at, detail: connection.provider });
    await enqueueEvent(tx, accountId, row.id, version, 'cancelled');
    if (notify && row.contact_id && row.start_at > now) await enqueueNotice(tx, accountId, row.id, version, 'cancelled');
    return { outcome: 'cancelled', appointmentId: row.id };
  };

  if (booking.kind === 'cancelled') {
    // Moved in the app, not cancelled: the new booking's own delivery moves our appointment. No tombstone either, or
    // the late delivery of this booking would tell the customer that it was cancelled.
    if (booking.rescheduled) return { outcome: 'duplicate' };
    if (!ref) {
      await saveRef(booking.externalId, null);
      return { outcome: 'tombstoned' };
    }
    const row = await confirmed(ref.appointment_id);
    if (!row) return { outcome: 'duplicate' };
    await tx.$executeRaw`UPDATE external_booking_refs SET cancelled_at=${now}
      WHERE account_id=${accountId}::uuid AND connection_id=${connection.id}::uuid AND external_id=${booking.externalId}`;
    return cancel(row);
  }

  if (ref && !ref.appointment_id) {
    // Cancelled before this delivery came. If it replaced a booking we hold, that one is over too; if that one has not
    // come yet, it must make nothing either.
    if (booking.previousExternalId && !previousRef) await saveRef(booking.previousExternalId, null);
    const replaced = await confirmed(previousRef?.appointment_id);
    return replaced ? cancel(replaced) : { outcome: 'duplicate' };
  }
  // "Booked" never moves a booking: this is a late delivery or a repeat.
  if (ref && booking.kind === 'booked') {
    const current = ref.appointment_id as string;
    if (booking.previousExternalId && !previousRef) {
      // A later booking of the chain claimed this one; the one before it has not come yet.
      await saveRef(booking.previousExternalId, current);
    } else if (previousRef?.appointment_id && previousRef.appointment_id !== current) {
      // The later booking came first and made its own appointment, so the one at the older time is left over.
      const leftover = await confirmed(previousRef.appointment_id);
      if (leftover) {
        await cancel(leftover, false);
        await tx.$executeRaw`UPDATE external_booking_refs SET appointment_id=${current}::uuid
          WHERE account_id=${accountId}::uuid AND connection_id=${connection.id}::uuid AND appointment_id=${leftover.id}::uuid`;
      }
    }
    return { outcome: 'duplicate', appointmentId: current };
  }

  const known = await confirmed(ref ? ref.appointment_id : previousRef?.appointment_id);
  if (ref && !known) return { outcome: 'duplicate' };
  if (!known && !connection.enabled) return { outcome: 'ignored' };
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
  const target = await newBookingTarget(tx, input, startAt);
  if ('problem' in target) return skipped(target.problem);
  // Nothing has been written on this path yet.
  if (input.contactId === undefined) return { outcome: 'needs_contact' };
  const { endAt } = target;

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
