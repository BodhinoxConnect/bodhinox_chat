// Which stored days of Meta's figures count while the WhatsApp spend report is on (backlog 321): only those the spend sync has read and
// knows to be this workspace's own (whatsapp_cost_reads.known, src/lib/whatsapp/spend-sync.ts). One place for everybody who adds up
// whatsapp_message_costs: the spend report, the cost card, the wizard's price and the spend alert. With the switch off, every stored day
// counts, as before.
import { Prisma } from '@prisma/client';

import type { TenantTransaction } from '@/lib/db/tenant';
import { whatsappSpendReportEnabled } from './spend-config';

const ALL_DAYS = Prisma.sql`true`;
const KNOWN_DAYS = Prisma.sql`EXISTS (SELECT 1 FROM whatsapp_cost_reads known_read WHERE known_read.account_id=whatsapp_message_costs.account_id
  AND known_read.waba_id=whatsapp_message_costs.waba_id AND known_read.day=whatsapp_message_costs.day AND known_read.known)`;

/** The condition for a query on whatsapp_message_costs (without an alias). */
export const countedDays = (): Prisma.Sql => (whatsappSpendReportEnabled() ? KNOWN_DAYS : ALL_DAYS);

/** Days of a period, up to today, without figures for a connected WhatsApp account, or whose stored figures do not count. 0 with the switch off. */
export async function daysWithoutFigures(tx: TenantTransaction, accountId: string, startDay: string, endDay: string): Promise<number> {
  if (!whatsappSpendReportEnabled()) return 0;
  const [row] = await tx.$queryRaw<{ n: number }[]>`
    SELECT count(DISTINCT day)::int AS n FROM (
      SELECT d::date AS day FROM generate_series(${startDay}::date, LEAST(${endDay}::date, (now() AT TIME ZONE 'UTC')::date), interval '1 day') d
        CROSS JOIN (SELECT DISTINCT waba_id FROM whatsapp_config WHERE account_id=${accountId}::uuid AND status='connected' AND waba_id ~ '^[0-9]{1,32}$') live
        LEFT JOIN whatsapp_cost_reads r ON r.account_id=${accountId}::uuid AND r.waba_id=live.waba_id AND r.day=d::date AND r.known
        WHERE r.day IS NULL
      UNION ALL
      SELECT day FROM whatsapp_message_costs
        WHERE account_id=${accountId}::uuid AND day BETWEEN ${startDay}::date AND ${endDay}::date AND NOT ${KNOWN_DAYS}) missing`;
  return Number(row?.n ?? 0);
}
