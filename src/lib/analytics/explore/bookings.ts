// Appointments by the day they are for (appointments.local_date, the day in the appointment's own zone).

import { Prisma } from '@prisma/client';
import { groupedRows } from './contacts';
import { localKey, whenKey, type ExploreSource, type SourceQuery } from './source';

function fixed(id: SourceQuery['split']) {
  switch (id) {
    case 'service': return { key: Prisma.sql`a.service_id::text`, name: Prisma.sql`a.service_name` };
    case 'bookingStatus': return { key: Prisma.sql`a.status`, name: Prisma.sql`NULL::text` };
    case 'bookingSource': return { key: Prisma.sql`a.source`, name: Prisma.sql`NULL::text` };
    default: throw new Error(`Unknown bookings grouping: ${id}`);
  }
}

export const bookingsSource: ExploreSource = {
  async run({ tx, accountId, range, group, split, measures }) {
    // A date has no hours, so those come from the start time in the workspace's zone.
    const when = group === 'hour' || group === 'clock'
      ? whenKey(group, Prisma.sql`a.start_at`, range)
      : localKey(group, Prisma.sql`a.local_date::timestamp`);
    const { key, name } = when ? { key: when, name: Prisma.sql`NULL::text` } : fixed(group as SourceQuery['split']);
    const part = split ? fixed(split).key : Prisma.sql`NULL::text`;
    // Bookings that stand, as the Overview counts them; by status the held and cancelled ones show too.
    const statuses = group === 'bookingStatus' || split === 'bookingStatus'
      ? Prisma.sql`'held','confirmed','cancelled','completed','no_show'` : Prisma.sql`'confirmed','completed','no_show'`;
    const facts = Prisma.sql`SELECT ${key} AS key, ${name} AS name, ${part} AS part
      FROM appointments a
      WHERE a.account_id=${accountId}::uuid AND a.local_date >= ${range.startDay}::date AND a.local_date <= ${range.endDay}::date
        AND a.status IN (${statuses})`;
    return groupedRows(tx, facts, measures, measures.map(() => Prisma.sql`count(*)::int`), !when);
  },
};
