/**
 * How far Plivo's call records were read (ca1-d, design 3.4 and 3.7): the one row of voice_provider_checks. Server only.
 *
 * The table has no workspace and no workspace data, and only the worker role may read it, so everything here uses the
 * worker client outside withTenant. read_to never moves back.
 */
import { getWorkerPrisma } from '@/lib/db/prisma';
import { RECORD_DELAY_SECONDS } from '@/lib/voice/confirmation';

/** What a failed read is called. Stored and logged in place of anything Plivo said. */
export type ProviderCheckError = 'sign_in_failed' | 'too_many' | 'unavailable' | 'bad_reply';

/** `deepAt`: the last finished look back over 24 hours. `deepTo`: how far an unfinished one has come, else null. */
export interface ProviderCheckState { readTo: Date | null; deepAt: Date | null; deepTo: Date | null }

/**
 * Plivo's records are complete up to this time: read_to minus the five minutes a record may need to appear. Null when
 * they were never read. Pass it to voiceConfirmation(); a caller whose read fails shows 'cannot_check'.
 */
export async function voiceCheckedTo(): Promise<Date | null> {
  const [row] = await getWorkerPrisma().$queryRaw<{ read_to: Date | null }[]>`SELECT read_to FROM voice_provider_checks WHERE provider = 'plivo'`;
  return row?.read_to ? new Date(row.read_to.getTime() - RECORD_DELAY_SECONDS * 1000) : null;
}

/** The row of the records reader, made on its first run. */
export async function providerCheckState(): Promise<ProviderCheckState> {
  const db = getWorkerPrisma();
  await db.$executeRaw`INSERT INTO voice_provider_checks(provider) VALUES('plivo') ON CONFLICT (provider) DO NOTHING`;
  const [row] = await db.$queryRaw<{ read_to: Date | null; deep_at: Date | null; deep_to: Date | null }[]>`SELECT read_to, deep_at, deep_to
    FROM voice_provider_checks WHERE provider = 'plivo'`;
  return { readTo: row?.read_to ?? null, deepAt: row?.deep_at ?? null, deepTo: row?.deep_to ?? null };
}

/** The records up to `to` were read in full. A time before the stored one changes nothing. */
export async function advanceReadTo(to: Date): Promise<void> {
  await getWorkerPrisma().$executeRaw`UPDATE voice_provider_checks SET read_to = GREATEST(read_to, ${to}::timestamptz) WHERE provider = 'plivo'`;
}

/** The look back was read up to `to`; the next run goes on there. */
export async function advanceDeepTo(to: Date): Promise<void> {
  await getWorkerPrisma().$executeRaw`UPDATE voice_provider_checks SET deep_to = ${to}::timestamptz WHERE provider = 'plivo'`;
}

/**
 * The end of a run. A run without an error is a good check, also when its time ran out before the end of a backlog;
 * `deep` says that the look back over 24 hours was finished. The last error stays stored with its time: it is the
 * current state only while last_error_at is later than last_ok_at.
 */
export async function recordProviderCheck(result: { error: ProviderCheckError | null; deep: boolean }): Promise<void> {
  const db = getWorkerPrisma();
  if (result.error) await db.$executeRaw`UPDATE voice_provider_checks SET last_error = ${result.error}, last_error_at = now() WHERE provider = 'plivo'`;
  else await db.$executeRaw`UPDATE voice_provider_checks SET last_ok_at = now(), deep_at = CASE WHEN ${result.deep}::boolean THEN now() ELSE deep_at END,
      deep_to = CASE WHEN ${result.deep}::boolean THEN NULL ELSE deep_to END
    WHERE provider = 'plivo'`;
}
