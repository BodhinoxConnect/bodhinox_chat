// Which stored days of Meta's figures count while the WhatsApp spend report is on (backlog 321): only those the spend sync has looked at
// and knows to be this workspace's own (whatsapp_cost_reads.known, src/lib/whatsapp/spend-sync.ts). One place for everybody who adds up
// whatsapp_message_costs: the spend report, the cost card, the wizard's price and the spend alert. With the switch off, every stored day
// counts, as before.
import { Prisma } from '@prisma/client';

import type { TenantTransaction } from '@/lib/db/tenant';
import { HISTORY_DAYS, lastSettledDay, whatsappSpendReportEnabled } from './spend-config';

const ALL_DAYS = Prisma.sql`true`;
const KNOWN_DAYS = Prisma.sql`EXISTS (SELECT 1 FROM whatsapp_cost_reads known_read WHERE known_read.account_id=whatsapp_message_costs.account_id
  AND known_read.waba_id=whatsapp_message_costs.waba_id AND known_read.day=whatsapp_message_costs.day AND known_read.known)`;

/** The condition for a query on whatsapp_message_costs (without an alias). */
export const countedDays = (): Prisma.Sql => (whatsappSpendReportEnabled() ? KNOWN_DAYS : ALL_DAYS);

/** What is missing in the figures of a period. A day is in one count only. */
export interface FigureGaps {
  /** Days that will be read. */
  waiting: number;
  /** Days that may never have figures: too old for Meta, of an account without a connected number, or not certain whose they are. */
  never: number;
  /** The period has days that are not over yet, or only just: their figures can still change, and none yet is nothing missing. */
  open: boolean;
}

/** Undefined with the switch off, and when nothing is to be said. */
export async function figureGaps(tx: TenantTransaction, accountId: string, startDay: string, endDay: string): Promise<FigureGaps | undefined> {
  if (!whatsappSpendReportEnabled()) return undefined;
  const settled = lastSettledDay(Date.now());
  const [row] = await tx.$queryRaw<{ waiting: number; never: number; live: boolean }[]>`
    WITH live AS (SELECT DISTINCT waba_id FROM whatsapp_config WHERE account_id=${accountId}::uuid AND status='connected' AND waba_id ~ '^[0-9]{1,32}$'),
    hidden AS (SELECT DISTINCT waba_id, day FROM whatsapp_message_costs
      WHERE account_id=${accountId}::uuid AND day BETWEEN ${startDay}::date AND ${endDay}::date AND NOT ${KNOWN_DAYS}),
    gaps AS (
      SELECT d::date AS day, r.day IS NOT NULL OR d::date < (now() AT TIME ZONE 'UTC')::date - ${HISTORY_DAYS}::int AS never
      FROM generate_series(${startDay}::date, LEAST(${endDay}::date, (now() AT TIME ZONE 'UTC')::date), interval '1 day') d
        CROSS JOIN live LEFT JOIN whatsapp_cost_reads r ON r.account_id=${accountId}::uuid AND r.waba_id=live.waba_id AND r.day=d::date
        WHERE r.known IS NOT TRUE AND (d::date <= ${settled}::date OR r.day IS NOT NULL)
      UNION ALL SELECT day, waba_id NOT IN (SELECT waba_id FROM live) FROM hidden
    ), days AS (SELECT day, bool_or(never) AS never FROM gaps GROUP BY day)
    SELECT (SELECT count(*)::int FROM days WHERE NOT never) AS waiting, (SELECT count(*)::int FROM days WHERE never) AS never,
      EXISTS (SELECT 1 FROM live) AS live`;
  const gaps = { waiting: Number(row?.waiting ?? 0), never: Number(row?.never ?? 0), open: Boolean(row?.live) && endDay > settled };
  return gaps.waiting || gaps.never || gaps.open ? gaps : undefined;
}
