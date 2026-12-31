// The usernames shown in the contact export and the public API (A07, 149 and 155), behind contactToolsEnabled().

import { Prisma } from '@prisma/client';

/** The Instagram usernames of the contact in `contacts c`, each once (two connected accounts can know the same person), the oldest first. */
export const INSTAGRAM_USERNAMES = Prisma.sql`ARRAY(SELECT i.username FROM contact_channel_identities i
  WHERE i.account_id=c.account_id AND i.contact_id=c.id AND i.channel='instagram' AND i.username<>''
  GROUP BY i.username ORDER BY min(i.created_at), i.username)`;
