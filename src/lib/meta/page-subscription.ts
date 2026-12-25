// The only place that changes which webhook fields our Meta app receives from a Facebook Page.
//
// Meta keeps one subscription per app and Page, and one Page can serve several connections: lead forms (Meta Ads)
// and Instagram, in this workspace or in another one. So nothing here writes only its own fields: under a lock per
// Page it reads what the Page sends now, writes the full list and reads it back. A connection that ends gives up
// only the fields no other live connection needs; the app leaves the Page when nothing uses it any more.
//
// Another workspace is only ever asked "does a live connection of yours use this Page, and for what": its token is
// never read, and neither the caller nor a log learns that it exists. Logs carry Meta's codes only.
// The lock is a worker transaction that holds nothing else, open during a few Graph calls (a rare admin action).
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { isMetaTokenInvalid, metaErrorCode, pageSubscribedFields, subscribePage, unsubscribePage } from '@/lib/instagram/graph';
import { MetaApiError } from '@/lib/whatsapp/meta-api';

/** What a live connection needs from its Page. `unified` needs the app on the Page; `feed` is the field that puts it there. */
const FIELDS = {
  leads: ['leadgen'],
  facebook_page: ['messages', 'messaging_postbacks'],
  unified: ['feed'],
} as const satisfies Record<string, readonly string[]>;
/** What ends with a connection. Instagram: both kinds, as an account can have moved from one login to the other. */
const ENDING: Record<'leads' | 'instagram', readonly string[]> = {
  leads: FIELDS.leads,
  instagram: [...FIELDS.facebook_page, ...FIELDS.unified],
};

export interface PageAccess { pageId: string; pageToken: string }

const LOCK_TIMEOUT_MS = 120_000;
/** crm_instagram_accounts_for_sweep() returns at most this many workspaces: a full answer may be incomplete. */
const SWEEP_LIMIT = 5_000;

function underPageLock<T>(accountId: string, pageId: string, work: () => Promise<T>): Promise<T> {
  return withTenant({ accountId, role: 'owner' }, async (tx) => {
    await tx.$executeRaw`SELECT set_config('lock_timeout', '30s', true)`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`meta-page:${pageId}`}, 0))`;
    return work();
  }, getWorkerPrisma(), { timeoutMs: LOCK_TIMEOUT_MS });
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
 * The fields live connections of every workspace need from this Page, without the one that is ending. Row security
 * keeps a query inside one workspace, so Instagram is asked workspace by workspace.
 * shortcut: one lookup per workspace with Instagram. Wave 43 (Messenger) adds one database function for it.
 */
async function neededFields(accountId: string, pageId: string, ending: { leads: boolean; instagramAccountId: string | null }): Promise<Set<string>> {
  const db = getWorkerPrisma();
  const needed = new Set<string>();
  const [owner] = await db.$queryRaw<{ owner: string | null }[]>`SELECT crm_page_owner_account(${pageId})::text AS owner`;
  if (owner?.owner && !(ending.leads && owner.owner === accountId)) FIELDS.leads.forEach((f) => needed.add(f));
  const workspaces = await db.$queryRaw<{ id: string }[]>`SELECT account_id::text AS id FROM crm_instagram_accounts_for_sweep()`;
  if (workspaces.length >= SWEEP_LIMIT) return new Set(Object.values(FIELDS).flat());
  for (const { id } of workspaces) {
    const kinds = await withTenant({ accountId: id, role: 'owner' }, (tx) => tx.$queryRaw<{ kind: string }[]>`
      SELECT DISTINCT connection_kind AS kind FROM instagram_accounts
      WHERE account_id=${id}::uuid AND facebook_page_id=${pageId} AND status<>'disconnected'
        AND id IS DISTINCT FROM ${ending.instagramAccountId}::uuid`, db);
    for (const { kind } of kinds) if (kind === 'facebook_page' || kind === 'unified') FIELDS[kind].forEach((f) => needed.add(f));
  }
  return needed;
}

/** Meta refused the call because this token may not ask for one of the fields (codes 10 and 200 to 299). */
const isPermissionRefusal = (error: unknown): boolean =>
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
 */
export async function subscribePageFor(accountId: string, page: PageAccess, use: keyof typeof FIELDS): Promise<void> {
  const own: readonly string[] = FIELDS[use];
  await underPageLock(accountId, page.pageId, async () => {
    const current = await currentFields(page);
    const keep = current ?? [...await neededFields(accountId, page.pageId, { leads: false, instagramAccountId: null })];
    let after: string[] | null;
    try {
      after = await writeFields(page, [...new Set([...keep, ...own])]);
    } catch (error) {
      // Unified Login only needs the app on the Page, and another connection of ours already put it there.
      if (use === 'unified' && current?.length && isPermissionRefusal(error)) return;
      throw error;
    }
    if (after && !own.every((f) => after.includes(f))) throw new MetaApiError('Meta API error: page subscribe', { httpStatus: 502 });
  });
}

/**
 * A connection ends, or its connect failed: gives up its fields. When in doubt the Page stays as it is, because an
 * unused field is ignored on arrival while a missing one stops somebody's leads or messages.
 * Throws when Meta could not be reached; the caller decides whether that stops the disconnect.
 */
export async function releasePageFor(accountId: string, page: PageAccess, ending: 'leads' | 'instagram',
  instagramAccountId: string | null = null): Promise<void> {
  await underPageLock(accountId, page.pageId, async () => {
    const current = await currentFields(page);
    if (current && !current.length) return; // Our app is not on this Page.
    const needed = await neededFields(accountId, page.pageId, { leads: ending === 'leads', instagramAccountId });
    if (!current && needed.size) return;
    let next = (current ?? []).filter((f) => needed.has(f) || !ENDING[ending].includes(f));
    if (!next.length) next = [...needed];
    if (!next.length) return unsubscribePage(page.pageId, page.pageToken);
    if (current && next.length === current.length && next.every((f) => current.includes(f))) return;
    try {
      await writeFields(page, next);
    } catch (error) {
      // This token may not ask for the other connection's fields: leave the list as it is.
      if (!isPermissionRefusal(error)) throw error;
    }
  });
}
