/**
 * Has the phone company confirmed this AI call? (ca1-d, design 3.7.) The one rule for the badge on a call, for what may
 * appear in a contact's history, and for what CA-2 may read or write. Pure; the console's and the alert's SQL functions
 * (migration voice_line_status) say the same, and database tests compare them.
 *
 * A phone call only our own voice service reported could be invented by a thief of its secret. Plivo's record of the call
 * is the proof. "Not confirmed" is said only when Plivo's records were read past the end of the call; before that it is
 * "cannot check", so an outage of Plivo never looks like an attack.
 */
import { Prisma } from '@prisma/client';

export type VoiceConfirmation = 'not_needed' | 'confirmed' | 'waiting' | 'cannot_check' | 'not_confirmed';

/** A call is not judged before this long after its end: the record must arrive and be matched (looks at 1, 3, 7, 15 minutes). */
export const CONFIRMATION_GRACE_SECONDS = 900;
/** How long a record may need to appear at Plivo [assumed; CA-0 measures it]. checkedTo is read_to minus this. */
export const RECORD_DELAY_SECONDS = 300;

/** The voice_calls columns the rule reads. */
export interface ConfirmableCall {
  channel: string;
  direction: string;
  status: string;
  answered_at: Date | null;
  ended_at: Date | null;
  provider_confirmed_at: Date | null;
}

/**
 * `checkedTo` is voiceCheckedTo() (provider-check.ts): how far Plivo's records are complete, or null when they were never
 * read or the read failed. Never last_ok_at: Plivo can answer well while a part of its records is still unread.
 */
export function voiceConfirmation(call: ConfirmableCall, now: Date, checkedTo: Date | null): VoiceConfirmation {
  if (call.channel !== 'pstn') return 'not_needed';
  if (call.provider_confirmed_at) return 'confirmed';
  // ca3-c: a call we made that failed before anybody answered. Often the phone was never dialled, so Plivo has no record to wait for, and it claims no talk.
  if (call.direction === 'outbound' && call.status === 'failed' && !call.answered_at) return 'waiting';
  if (!call.ended_at || now.getTime() - call.ended_at.getTime() < CONFIRMATION_GRACE_SECONDS * 1000) return 'waiting';
  if (!checkedTo || checkedTo.getTime() < call.ended_at.getTime()) return 'cannot_check';
  return 'not_confirmed';
}

/** A table alias, never a value of a request. */
const column = (alias: string, name: string): Prisma.Sql => {
  if (!/^[a-z_][a-z0-9_]{0,30}$/.test(alias)) throw new Error('Invalid SQL alias');
  return Prisma.raw(`${alias}.${name}`);
};

/** SQL condition on voice_calls under `alias`: only such a call may appear in a contact's history or be used by CA-2. */
export function voiceProvenSql(alias: string): Prisma.Sql {
  return Prisma.sql`(${column(alias, 'channel')} <> 'pstn' OR ${column(alias, 'provider_confirmed_at')} IS NOT NULL)`;
}
