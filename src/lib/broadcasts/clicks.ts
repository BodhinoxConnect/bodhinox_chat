// Records a campaign link click and returns where to send the visitor.
// Only the campaign's stored destination is ever returned (see tracking.ts).

import { createHash } from 'node:crypto';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { campaignListToolsEnabled } from './list-tools-flag';
import { CLICK_TOKEN, applyUtm, type UtmTags } from './tracking';

/** The campaign's link tags (ie-b), read in its own workspace. */
async function utmTagsOf(tx: TenantTransaction, accountId: string, broadcastId: string): Promise<UtmTags | undefined> {
  const [tags] = await tx.$queryRaw<UtmTags[]>`SELECT utm_source AS source, utm_medium AS medium, utm_campaign AS campaign
    FROM broadcasts WHERE account_id=${accountId}::uuid AND id=${broadcastId}::uuid`;
  return tags;
}

/** The destination for a token without recording anything (rate-limited repeat hits). */
export async function clickDestination(token: string): Promise<string | null> {
  if (!CLICK_TOKEN.test(token)) return null;
  if (campaignListToolsEnabled()) {
    const db = getWorkerPrisma();
    const [tagged] = await db.$queryRaw<{ account_id: string; broadcast_id: string; tracked_url: string }[]>`
      SELECT account_id::text, broadcast_id::text, tracked_url FROM resolve_click_token(${token})`;
    if (!tagged) return null;
    return applyUtm(tagged.tracked_url, await withTenant({ accountId: tagged.account_id, role: 'owner' },
      (tx) => utmTagsOf(tx, tagged.account_id, tagged.broadcast_id), db));
  }
  const [hit] = await getWorkerPrisma().$queryRaw<{ tracked_url: string }[]>`SELECT tracked_url FROM resolve_click_token(${token})`;
  return hit?.tracked_url ?? null;
}

/** The destination for a valid token after recording the click, or null for an unknown token. */
export async function recordClick(token: string, ip: string | null): Promise<string | null> {
  if (!CLICK_TOKEN.test(token)) return null;
  const db = getWorkerPrisma();
  const [hit] = await db.$queryRaw<{ account_id: string; broadcast_id: string; recipient_id: string; tracked_url: string }[]>`
    SELECT account_id::text, broadcast_id::text, recipient_id::text, tracked_url FROM resolve_click_token(${token})`;
  if (!hit) return null;
  // Keyed hash: the stored value cannot be reversed to an IP without the server key.
  const ipHash = ip ? createHash('sha256').update(`${ip}|${process.env.ENCRYPTION_KEY ?? ''}`).digest('hex') : null;
  const tags = await withTenant({ accountId: hit.account_id, role: 'owner' }, async (tx) => {
    await tx.$executeRaw`INSERT INTO broadcast_clicks(account_id,broadcast_id,recipient_id,ip_hash)
      VALUES(${hit.account_id}::uuid,${hit.broadcast_id}::uuid,${hit.recipient_id}::uuid,${ipHash})`;
    // click_count counts people, so only a recipient's first click raises it.
    const first = await tx.$executeRaw`UPDATE broadcast_recipients SET clicked_at=now()
      WHERE account_id=${hit.account_id}::uuid AND id=${hit.recipient_id}::uuid AND clicked_at IS NULL`;
    if (first) await tx.$executeRaw`UPDATE broadcasts SET click_count=click_count+1
      WHERE account_id=${hit.account_id}::uuid AND id=${hit.broadcast_id}::uuid`;
    return campaignListToolsEnabled() ? utmTagsOf(tx, hit.account_id, hit.broadcast_id) : undefined;
  }, db);
  return applyUtm(hit.tracked_url, tags);
}
