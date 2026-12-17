// The public side of a tracked chat link. Worker role: the visitor is nobody's member. Nothing about the visitor
// (address, user agent, query string) is stored or logged, only the page they came from and a device class.
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { waMeDigits, waMeLink } from '@/lib/whatsapp/chat-link';
import type { Device } from './config';
import { withRef } from './ref';

export interface ResolvedChatLink { linkId: string; accountId: string }

/** The link a code names, unless it is unknown or archived. */
export async function resolveChatLink(code: string): Promise<ResolvedChatLink | null> {
  const [row] = await getWorkerPrisma().$queryRaw<{ link_id: string; account_id: string }[]>`
    SELECT link_id::text AS link_id, account_id::text AS account_id FROM resolve_chat_link(${code})`;
  return row ? { linkId: row.link_id, accountId: row.account_id } : null;
}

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
