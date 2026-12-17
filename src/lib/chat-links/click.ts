// The public side of a tracked chat link. Worker role: the visitor is nobody's member. Nothing about the visitor
// (address, user agent, query string) is stored or logged, only the page they came from and a device class.
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { waMeDigits, waMeLink } from '@/lib/whatsapp/chat-link';
import type { Device } from './config';
import { withRef } from './ref';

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

/**
 * Where the click goes, and the click itself when `record`. The address is always wa.me with the link's own number,
 * read now: nothing in the request can change it. Null (and no click) when the link or its number is gone; removing a
 * number in Settings keeps its row, disconnected and without a token (lib/whatsapp/number-admin).
 */
export async function recordClickAndTarget(input: ResolvedChatLink & {
  record: boolean; host: string | null; path: string | null; device: Device;
}): Promise<string | null> {
  const { accountId, linkId } = input;
  return withTenant({ accountId, role: 'owner' }, async (tx) => {
    const [link] = await tx.$queryRaw<{ code: string; prefill: string; phone: string | null }[]>`
      SELECT l.code, l.prefill, w.display_phone_number AS phone
      FROM chat_links l JOIN whatsapp_config w ON w.account_id=l.account_id AND w.id=l.whatsapp_config_id
      WHERE l.account_id=${accountId}::uuid AND l.id=${linkId}::uuid AND l.archived_at IS NULL
        AND NOT (w.status='disconnected' AND w.access_token='')`;
    const digits = waMeDigits(link?.phone);
    if (!link || !digits) return null;
    if (input.record)
      await tx.$executeRaw`INSERT INTO chat_link_clicks(account_id,link_id,host,path,device)
        VALUES(${accountId}::uuid,${linkId}::uuid,${input.host},${input.path},${input.device})`;
    return waMeLink(digits, withRef(link.prefill, link.code));
  }, getWorkerPrisma());
}

// Over a limit: where the click goes, without counting it and at a bounded database cost. Per process. Each code, unknown
// ones too, is looked up at most once per CACHE_MS, and one query at a time answers every code waiting for it. So a link
// archived during a flood can stay open for up to CACHE_MS more.
const CACHE_MS = 30_000;
const CACHE_MAX = 10_000;
const cache = new Map<string, { until: number; target: Promise<string | null> }>();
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

export function uncountedTarget(code: string): Promise<string | null> {
  const hit = cache.get(code);
  if (hit && hit.until > Date.now()) return hit.target;
  cache.delete(code);
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value!);
  const target = resolveInBatch(code).then((link) =>
    link && recordClickAndTarget({ ...link, record: false, host: null, path: null, device: 'other' }));
  const entry = { until: Date.now() + CACHE_MS, target };
  cache.set(code, entry);
  // A failure is not remembered.
  target.catch(() => { if (cache.get(code) === entry) cache.delete(code); });
  return target;
}
