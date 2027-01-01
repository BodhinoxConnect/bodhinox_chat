// Records a campaign link click and returns where to send the visitor.
// Only the campaign's stored destination is ever returned (see tracking.ts).

import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { countClickPlace, type ClickPlace } from './click-places';
import { errorCode } from './failed-tags';
import { campaignListToolsEnabled } from './list-tools-flag';
import { linkOpensHere } from '@/lib/commerce/link-domain';
import { CLICK_TOKEN, applyUtm, type UtmTags } from './tracking';

/** The campaign's link tags (ie-b), read in its own workspace. */
async function utmTagsOf(tx: TenantTransaction, accountId: string, broadcastId: string): Promise<UtmTags | undefined> {
  const [tags] = await tx.$queryRaw<UtmTags[]>`SELECT utm_source AS source, utm_medium AS medium, utm_campaign AS campaign
    FROM broadcasts WHERE account_id=${accountId}::uuid AND id=${broadcastId}::uuid`;
  return tags;
}

/** The destination for a token without recording anything (rate-limited repeat hits). `only`: see linkAccountOf() (backlog 87). */
export async function clickDestination(token: string, only: string | null = null): Promise<string | null> {
  if (!CLICK_TOKEN.test(token)) return null;
  if (campaignListToolsEnabled()) {
    const db = getWorkerPrisma();
    const [tagged] = await db.$queryRaw<{ account_id: string; broadcast_id: string; tracked_url: string }[]>`
      SELECT account_id::text, broadcast_id::text, tracked_url FROM resolve_click_token(${token})`;
    if (!tagged || !linkOpensHere(only, tagged.account_id)) return null;
    return applyUtm(tagged.tracked_url, await withTenant({ accountId: tagged.account_id, role: 'owner' },
      (tx) => utmTagsOf(tx, tagged.account_id, tagged.broadcast_id), db));
  }
  const [hit] = await getWorkerPrisma().$queryRaw<{ account_id: string; tracked_url: string }[]>`SELECT account_id::text, tracked_url FROM resolve_click_token(${token})`;
  return hit && linkOpensHere(only, hit.account_id) ? hit.tracked_url : null;
}

interface Hit { account_id: string; broadcast_id: string; recipient_id: string; tracked_url: string }

/** Records one click made at `at` (now, when left out), then counts its device and country. Returns the campaign's link tags. */
async function record(hit: Hit, place: ClickPlace | null, at: Date | null = null): Promise<UtmTags | undefined> {
  const { first, tags } = await withTenant({ accountId: hit.account_id, role: 'owner' }, async (tx) => {
    // Far more than the clicks of one campaign wait for each other: only a change of a whole large campaign holds its rows longer.
    await tx.$executeRaw`SET LOCAL lock_timeout = '3s'`;
    await tx.$executeRaw`INSERT INTO broadcast_clicks(account_id,broadcast_id,recipient_id,clicked_at)
      VALUES(${hit.account_id}::uuid,${hit.broadcast_id}::uuid,${hit.recipient_id}::uuid,COALESCE(${at}::timestamptz,now()))`;
    // click_count counts people, so only a recipient's first click raises it.
    const [first] = await tx.$queryRaw<{ variant_id: string | null }[]>`UPDATE broadcast_recipients SET clicked_at=COALESCE(${at}::timestamptz,now())
      WHERE account_id=${hit.account_id}::uuid AND id=${hit.recipient_id}::uuid AND clicked_at IS NULL RETURNING variant_id::text`;
    if (first) await tx.$executeRaw`UPDATE broadcasts SET click_count=click_count+1
      WHERE account_id=${hit.account_id}::uuid AND id=${hit.broadcast_id}::uuid`;
    return { first, tags: campaignListToolsEnabled() ? await utmTagsOf(tx, hit.account_id, hit.broadcast_id) : undefined };
  }, getWorkerPrisma(), { timeoutMs: 5_000 });
  if (place && first) countClickPlace({ accountId: hit.account_id, broadcastId: hit.broadcast_id, variantId: first.variant_id }, place);
  return tags;
}

/** lock_not_available: the one error after which the transaction is certainly undone, so its click may be recorded again. */
const ROW_HELD = '55P03';
const notRecorded = (error: unknown) =>
  console.error('[click] not recorded', { category: error instanceof Error ? error.name : 'Error', code: errorCode(error), clicks: 1 });

/** Clicks behind a held row, recorded again after the answer. In memory: a process that stops loses them. */
export const AGAIN = { waiting: 500, writers: 2, tries: 10, pauseMs: 1_000 };
const again: { hit: Hit; place: ClickPlace | null; at: Date; tries: number }[] = [];
let writers = 0;
/** Clicks given up since the last log line. */
let lost = 0;

function recordLater(hit: Hit, place: ClickPlace | null, at: Date): void {
  if (again.length < AGAIN.waiting) again.push({ hit, place, at, tries: 0 });
  else lost += 1;
  if (writers < AGAIN.writers) void writeAgain();
}

async function writeAgain(): Promise<void> {
  writers += 1;
  let held = true;
  do {
    if (held) await new Promise((resolve) => setTimeout(resolve, AGAIN.pauseMs));
    held = false;
    const click = again.shift();
    if (click) await record(click.hit, click.place, click.at).catch((error: unknown) => {
      if (errorCode(error) !== ROW_HELD) return notRecorded(error);
      held = true;
      if ((click.tries += 1) < AGAIN.tries) again.push(click);
      else lost += 1;
    });
    if (lost) console.error('[click] not recorded', { category: 'busy', code: ROW_HELD, clicks: lost });
    lost = 0;
  } while (again.length);
  writers -= 1;
}

/**
 * The destination for a valid token after recording the click, or null for an unknown token. A click that cannot be stored still
 * gets its destination; behind a held row it is recorded after the answer. After any other error it is not tried again: it may have
 * been stored. `place` (CLICK_DETAILS_ENABLED) is counted once per recipient, only after its click is stored, and nothing waits for it.
 */
export async function recordClick(token: string, place: ClickPlace | null = null, only: string | null = null): Promise<string | null> {
  if (!CLICK_TOKEN.test(token)) return null;
  const at = new Date();
  const [hit] = await getWorkerPrisma().$queryRaw<Hit[]>`
    SELECT account_id::text, broadcast_id::text, recipient_id::text, tracked_url FROM resolve_click_token(${token})`;
  if (!hit || !linkOpensHere(only, hit.account_id)) return null;
  try {
    return applyUtm(hit.tracked_url, await record(hit, place));
  } catch (error) {
    if (errorCode(error) === ROW_HELD) recordLater(hit, place, at);
    else notRecorded(error);
    // The connections may all be waiting: ask again only for the link tags, and go without them rather than not at all.
    return campaignListToolsEnabled() ? clickDestination(token).catch(() => hit.tracked_url) : hit.tracked_url;
  }
}
