// The public side of a tracked chat link. Worker role: the visitor is nobody's member. Nothing about the visitor
// (address, user agent, query string) is stored or logged, only the page they came from and a device class.
import { suspensionReason } from '@/lib/billing/suspension';
import { isLinkAddressTx, linkOpensHere } from '@/lib/commerce/link-domain';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { waMeDigits, waMeLink } from '@/lib/whatsapp/chat-link';
import { qrWebLinksEnabled, type Device } from './config';
import { withRef } from './ref';
import { webLinkUrl } from './web-url';

export interface ResolvedChatLink { linkId: string; accountId: string }

/** The links these codes name; an unknown or archived code is left out. */
async function resolveChatLinks(codes: string[]): Promise<Map<string, ResolvedChatLink>> {
  const rows = await getWorkerPrisma().$queryRaw<{ code: string; link_id: string; account_id: string }[]>`
    SELECT c.code, r.link_id::text AS link_id, r.account_id::text AS account_id FROM unnest(${codes}::text[]) AS c(code)
    CROSS JOIN LATERAL resolve_chat_link(c.code) r`;
  return new Map(rows.map((row) => [row.code, { linkId: row.link_id, accountId: row.account_id }]));
}

/** The link a code names, unless it is unknown or archived. */
export const resolveChatLink = async (code: string): Promise<ResolvedChatLink | null> => (await resolveChatLinks([code])).get(code) ?? null;

type Click = ResolvedChatLink & { record: boolean; host: string | null; path: string | null; device: Device };

/**
 * Where the click goes, and the click itself when `record`: wa.me with the link's own number, or the link's own web address
 * (backlog 299), read and checked now, so nothing in the request can change it. Null (and no click) when the link or its
 * number is gone, or a web address may not be opened (any more): also while staff have suspended the workspace or its owner
 * is deleting it, so nobody keeps a page of theirs open on our domain (an unpaid bill does not stop printed codes). Removing a number in Settings keeps its row, disconnected
 * and without a token (lib/whatsapp/number-admin).
 */
export const recordClickAndTarget = async (input: Click): Promise<string | null> => (await openLink(input))?.target ?? null;

async function openLink(input: Click): Promise<{ target: string; web: boolean } | null> {
  const { accountId, linkId } = input;
  return withTenant({ accountId, role: 'owner' }, async (tx) => {
    const [link] = await tx.$queryRaw<{ code: string; prefill: string; phone: string | null; web_url: string | null }[]>`
      SELECT l.code, l.prefill, w.display_phone_number AS phone, l.web_url
      FROM chat_links l LEFT JOIN whatsapp_config w ON w.account_id=l.account_id AND w.id=l.whatsapp_config_id
        AND NOT (w.status='disconnected' AND w.access_token='')
      WHERE l.account_id=${accountId}::uuid AND l.id=${linkId}::uuid AND l.archived_at IS NULL`;
    if (!link) return null;
    const web = Boolean(link.web_url);
    const digits = waMeDigits(link.phone);
    const target = web ? (qrWebLinksEnabled() ? webLinkUrl(link.web_url) : null) : digits && waMeLink(digits, withRef(link.prefill, link.code));
    if (!target) return null;
    if (web && await isLinkAddressTx(tx, target)) return null;
    if (web && ['admin', 'closing'].includes(await suspensionReason(tx, accountId) ?? '')) return null;
    if (input.record)
      await tx.$executeRaw`INSERT INTO chat_link_clicks(account_id,link_id,host,path,device)
        VALUES(${accountId}::uuid,${linkId}::uuid,${input.host},${input.path},${input.device})`;
    return { target, web };
  }, getWorkerPrisma());
}

// Over a limit: where the click goes, without counting it and at a bounded database cost. Per process. Each code, unknown
// ones too, is looked up at most once per CACHE_MS, and one query at a time answers every code waiting for it. So a link
// archived during a flood can stay open for up to CACHE_MS more. A web address is kept for WEB_CACHE_MS only: a changed one
// has to work soon, in every web process.
const CACHE_MS = 30_000;
const WEB_CACHE_MS = 5_000;
const CACHE_MAX = 10_000;
const cache = new Map<string, { until: number; target: Promise<{ url: string; accountId: string } | null> }>();
let batch: { codes: string[]; links: Promise<Map<string, ResolvedChatLink>> } | null = null;
let running: Promise<unknown> = Promise.resolve();

function resolveInBatch(code: string): Promise<ResolvedChatLink | null> {
  if (!batch) {
    const codes: string[] = [];
    const links = running.then(() => { batch = null; return resolveChatLinks(codes); });
    running = links.catch(() => undefined);
    batch = { codes, links };
  }
  batch.codes.push(code);
  return batch.links.then((links) => links.get(code) ?? null);
}

/** `only`: see linkAccountOf() (backlog 87). */
export async function uncountedTarget(code: string, only: string | null = null): Promise<string | null> {
  const found = await cachedTarget(code);
  return found && linkOpensHere(only, found.accountId) ? found.url : null;
}

function cachedTarget(code: string): Promise<{ url: string; accountId: string } | null> {
  const hit = cache.get(code);
  if (hit && hit.until > Date.now()) return hit.target;
  cache.delete(code);
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value!);
  const target = resolveInBatch(code).then(async (link) => {
    const found = link && await openLink({ ...link, record: false, host: null, path: null, device: 'other' });
    if (found?.web) entry.until = Math.min(entry.until, Date.now() + WEB_CACHE_MS);
    return link && found ? { url: found.target, accountId: link.accountId } : null;
  });
  const entry = { until: Date.now() + CACHE_MS, target };
  cache.set(code, entry);
  // A failure is not remembered.
  target.catch(() => { if (cache.get(code) === entry) cache.delete(code); });
  return target;
}
