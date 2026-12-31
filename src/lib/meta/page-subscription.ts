// The only place that changes which webhook fields our Meta app receives from a Facebook Page.
//
// Meta keeps one subscription per app and Page, and one Page can serve several connections: lead forms (Meta Ads),
// Instagram and Messenger, in this workspace or in another one. So nothing here writes only its own fields: under a lock per
// Page it reads what the Page sends now, writes the full list and reads it back. A connection that ends gives up
// only the fields no other live connection needs; the app leaves the Page when nothing uses it any more.
//
// Another workspace is only ever asked "does a live connection of yours use this Page, and for what": its token is
// never read, and neither the caller nor a log learns that it exists. Logs carry Meta's codes only.
// The lock is a worker transaction that holds nothing else, open during a few Graph calls (a rare admin action) and the
// save of the new connection; one at a time per process, so a burst of connects and disconnects never takes the pool
// webhooks and jobs share.
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { InstagramError } from '@/lib/instagram/errors';
import { isMetaTokenInvalid, metaErrorCode, pageSubscribedFields, subscribePage, unsubscribePage } from '@/lib/instagram/graph';
import { MetaApiError } from '@/lib/whatsapp/meta-api';

/** What a live connection needs from its Page. `unified` needs the app on the Page; `feed` is the field that puts it there. */
const FIELDS = {
  leads: ['leadgen'],
  facebook_page: ['messages', 'messaging_postbacks'],
  unified: ['feed'],
  // v2.3-f. An answer typed in Facebook's own Page inbox arrives as an echo.
  messenger: ['messages', 'messaging_postbacks', 'message_echoes'],
} as const satisfies Record<string, readonly string[]>;
/**
 * Fields only a connection we know of can need: every release drops them when none does, whichever connection ends,
 * because one that ended with a dead token could not give up its own.
 */
const KNOWN_USE: readonly string[] = [...FIELDS.leads, ...FIELDS.facebook_page, ...FIELDS.messenger];

type Ending = 'leads' | 'instagram' | 'messenger';

export interface PageAccess { pageId: string; pageToken: string }

const LOCK_TIMEOUT_MS = 120_000;

/** How long a call waits for its turn in this process before it answers `page_busy` (try again). */
const SLOT_WAIT_MS = 20_000;
let slot: Promise<void> = Promise.resolve();

/** Runs `work` when every earlier call of this process has ended, in order. */
async function oneAtATime<T>(work: () => Promise<T>): Promise<T> {
  const before = slot;
  let done = () => {};
  const mine = new Promise<void>((resolve) => { done = resolve; });
  slot = before.then(() => mine);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const free = await Promise.race([before.then(() => true),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), SLOT_WAIT_MS); })]);
    if (!free) throw new InstagramError('page_busy');
    return await work();
  } finally {
    clearTimeout(timer);
    done();
  }
}

function underPageLock<T>(accountId: string, pageId: string, work: () => Promise<T>): Promise<T> {
  return oneAtATime(async () => {
    let locked = false;
    try {
      return await withTenant({ accountId, role: 'owner' }, async (tx) => {
        await tx.$executeRaw`SELECT set_config('lock_timeout', '30s', true)`;
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`meta-page:${pageId}`}, 0))`;
        locked = true;
        return work();
      }, getWorkerPrisma(), { timeoutMs: LOCK_TIMEOUT_MS });
    } catch (error) {
      if (locked) throw error;
      // Another process holds this Page, or no connection was free: nothing was changed.
      console.error('[meta] Page lock not taken', error instanceof Error ? error.name : 'unknown');
      throw new InstagramError('page_busy');
    }
  });
}

/** The fields this Page sends our app now, or null when Meta's answer does not tell. A dead token is the caller's to handle. */
async function currentFields(page: PageAccess): Promise<string[] | null> {
  try {
    return await pageSubscribedFields(page.pageId, page.pageToken);
  } catch (error) {
    if (isMetaTokenInvalid(error)) throw error;
    console.error('[meta] Page subscription not read', metaErrorCode(error) ?? (error instanceof Error ? error.name : 'unknown'));
    return null;
  }
}

/**
 * The fields live connections of every workspace need from this Page, without the one that is ending (its row id in
 * any of the three tables). The database answers with names of uses only. Messenger counts with its switch off too:
 * its Pages stay connected, and a field nobody reads is ignored on arrival.
 */
async function neededFields(pageId: string, endingId: string | null): Promise<Set<string>> {
  const uses = await getWorkerPrisma().$queryRaw<{ use: string }[]>`SELECT u AS use FROM crm_page_subscription_uses(${pageId}, ${endingId}::uuid) u`;
  return new Set(uses.flatMap(({ use }): readonly string[] => (Object.hasOwn(FIELDS, use) ? FIELDS[use as keyof typeof FIELDS] : [])));
}

/** Meta refused the call because this token may not ask for one of the fields (codes 10 and 200 to 299). */
export const isPermissionRefusal = (error: unknown): boolean =>
  error instanceof MetaApiError && error.code !== null && (error.code === 10 || (error.code >= 200 && error.code < 300));

/** Writes the whole list and reads it back, once more when a field is missing. Returns what Meta says at the end (null = unclear). */
async function writeFields(page: PageAccess, fields: readonly string[]): Promise<string[] | null> {
  for (let attempt = 0; ; attempt++) {
    await subscribePage(page.pageId, page.pageToken, fields);
    const after = await currentFields(page);
    if (!after || attempt === 1 || fields.every((f) => after.includes(f))) return after;
  }
}

/**
 * Adds what this connection needs, keeping every field the Page already sends. A refusal changes nothing at Meta
 * and is thrown, so another connection's events never stop for this one.
 *
 * A connection whose row is stored only after the Page accepted passes `save`: it runs under the same lock, so a
 * disconnect at that moment cannot miss the new row and take its fields. `undo` gives the fields up again when the
 * save fails; inside `save` it must be used instead of releasePageFor, which would wait for this very lock.
 *
 * Messenger is stricter than the older uses. When Meta does not show the list it is refused, because the write could take
 * a `feed` no row names (see releasePageFor). After an unclear write it gives its fields up again.
 */
export async function subscribePageFor<T = void>(accountId: string, page: PageAccess, use: keyof typeof FIELDS,
  save?: (undo: () => Promise<void>) => Promise<T>): Promise<T> {
  const own: readonly string[] = FIELDS[use];
  const saved = async () => (await save?.(() => releaseLocked(page, use === 'leads' || use === 'messenger' ? use : 'instagram', null))) as T;
  return underPageLock(accountId, page.pageId, async () => {
    const current = await currentFields(page);
    if (!current && use === 'messenger') throw new MetaApiError('Meta API error: page fields not shown', { httpStatus: 502 });
    const keep = current ?? [...await neededFields(page.pageId, null)];
    try {
      const after = await writeFields(page, [...new Set([...keep, ...own])]);
      if (after && !own.every((f) => after.includes(f))) throw new MetaApiError('Meta API error: page subscribe', { httpStatus: 502 });
    } catch (error) {
      // No answer or a server error: Meta may have written the list. A refusal wrote nothing.
      if (use === 'messenger' && !(error instanceof MetaApiError && error.httpStatus < 500))
        await releaseLocked(page, 'messenger', null).catch((failure) =>
          console.error('[meta] Page fields not given up', metaErrorCode(failure) ?? (failure instanceof Error ? failure.name : 'unknown')));
      // Unified Login only needs the app on the Page, and another connection of ours already put it there.
      if (use === 'unified' && current?.length && isPermissionRefusal(error)) return saved();
      throw error;
    }
    return saved();
  });
}

/**
 * A connection ends, or its connect failed: gives up its fields. When in doubt the Page stays as it is, because an
 * unused field is ignored on arrival while a missing one stops somebody's leads or messages.
 * Throws when Meta could not be reached; the caller decides whether that stops the disconnect.
 *
 * `feed` goes only with an Instagram connection. When ads end and `feed` is all that is left, with no connection known
 * to need it, the app stays on the Page: a Unified Login account connected before 2026-12-03 has no facebook_page_id
 * and its Page was subscribed by hand, so its direct messages would stop without anyone seeing why.
 *
 * When Meta does not show the list, the end of Messenger therefore leaves the Page alone; events of a Page without a
 * connection are dropped on arrival. Ads and Instagram still take the app off a Page nobody is known to need, so that a
 * customer who disconnected does not go on sending us leads or messages.
 *
 * `endingId` is the row that ends, while it still counts as live. `end` instead ends the row itself, first and under the
 * same lock, so a connect of the same Page at that moment comes wholly before or after; false = there was nothing to end.
 */
export async function releasePageFor(accountId: string, page: PageAccess, ending: Ending, endingId: string | null = null,
  end?: () => Promise<boolean>): Promise<void> {
  await underPageLock(accountId, page.pageId, async () => {
    if (!end || await end()) await releaseLocked(page, ending, endingId);
  });
}

/** releasePageFor for a caller that holds the lock of the Page. */
async function releaseLocked(page: PageAccess, ending: Ending, endingId: string | null): Promise<void> {
  const current = await currentFields(page);
  if (current && !current.length) return; // Our app is not on this Page.
  const needed = await neededFields(page.pageId, endingId);
  if (!current && (needed.size || ending === 'messenger')) return;
  let next = (current ?? []).filter((f) => needed.has(f) || !(KNOWN_USE.includes(f) || (ending === 'instagram' && f === 'feed')));
  if (!next.length) next = [...needed];
  if (!next.length) return unsubscribePage(page.pageId, page.pageToken);
  if (current && next.length === current.length && next.every((f) => current.includes(f))) return;
  try {
    const after = await writeFields(page, next);
    // Meta kept what we left out, so a shorter list cannot be written: with no connection left the app goes. While
    // somebody needs the Page (or may, `feed` above), the extra fields stay.
    if (!needed.size && !next.includes('feed') && after?.some((f) => !next.includes(f))) await unsubscribePage(page.pageId, page.pageToken);
  } catch (error) {
    // This token may not ask for the other connection's fields: leave the list as it is.
    if (!isPermissionRefusal(error)) throw error;
  }
}
