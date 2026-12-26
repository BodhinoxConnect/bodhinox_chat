import { addDays, localDay, localMidnight, workspaceTimezone } from '@/lib/analytics/range';
import { zonedWallToUtc } from '@/lib/appointments/time';
import type { TenantTransaction } from '@/lib/db/tenant';

/** When a whole-day due date is alerted, in the workspace's time zone. */
const MORNING = '09:00';

/**
 * A picked due day is stored as its last minute (ticket-dialog.tsx), so "an hour before" would be close to midnight: such a
 * ticket is alerted that morning. Null for any other time, which is alerted TICKET_DUE_ALERT_MINUTES before (due.ts).
 */
export function wholeDayAlertAt(dueAt: Date, timezone: string): Date | null {
  const day = localDay(dueAt, timezone);
  if (localMidnight(addDays(day, 1), timezone).getTime() - 60_000 !== dueAt.getTime()) return null;
  return zonedWallToUtc(day, MORNING, timezone);
}

/** The value of tickets.due_alert_at to store with this due_at. */
export async function dueAlertAt(tx: TenantTransaction, accountId: string, dueAt: Date | null): Promise<Date | null> {
  return dueAt && wholeDayAlertAt(dueAt, await workspaceTimezone(tx, accountId));
}
