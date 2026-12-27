// v2.3-f: keeps the Messenger part of a verified `page` webhook delivery. Only events of a Page with a live connection are
// stored, one receipt per Page (provider 'meta_messenger') with its messenger.webhook job, in one worker transaction. The receipt
// names our connection (messenger_pages.id), so a Page that moves to another workspace before the job runs takes nothing with it.
import { createHash } from 'node:crypto';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { LONG_RETRY_ATTEMPTS } from '@/lib/jobs/retry';
import { MESSENGER_WEBHOOK_JOB } from './jobs';
import { cleanText, metaId, parseMessengerEvent } from './parse';

export const MESSENGER_WEBHOOK_PROVIDER = 'meta_messenger';

/** webhook_receipts.payload until the job is done; '{}' after it. Both ids of an event are text (contact erasure looks for them). */
export interface MessengerReceipt { messengerPageId: string; pageId: string; events: unknown[] }

/** The app whose own echoes are left out. */
export const messengerAppId = (): string | null => metaId(process.env.META_APP_ID?.trim());

/** The events worth keeping per Page id: messages, taps and other apps' echoes, nothing else of them. */
function eventsByPage(payload: Record<string, unknown>): Map<string, unknown[]> {
  const pages = new Map<string, unknown[]>(), appId = messengerAppId();
  for (const entry of payload.entry as { id?: unknown; messaging?: unknown }[]) {
    const pageId = metaId(entry.id);
    if (!pageId || !Array.isArray(entry.messaging)) continue;
    for (const raw of entry.messaging) {
      const parsed = parseMessengerEvent(pageId, raw, appId);
      if (parsed.kind === 'ignored') continue;
      const { timestamp, message, postback } = raw as Record<string, unknown>;
      const [sender, recipient] = parsed.kind === 'echo' ? [pageId, parsed.psid] : [parsed.psid, pageId];
      if (!pages.has(pageId)) pages.set(pageId, []);
      pages.get(pageId)!.push({ sender: { id: sender }, recipient: { id: recipient }, timestamp, message, postback });
    }
  }
  return pages;
}

/** Returns how many receipts hold the delivery; 0 when nothing in it is for a connected Page. Throws only when the database fails. */
export async function persistMessengerWebhook(raw: string, payload: Record<string, unknown>): Promise<number> {
  const pages = eventsByPage(payload);
  if (!pages.size) return 0;
  const live = await getWorkerPrisma().$queryRaw<{ page_id: string; messenger_page_id: string }[]>`
    SELECT p.id AS page_id, r.messenger_page_id::text AS messenger_page_id
    FROM unnest(${[...pages.keys()]}::text[]) AS p(id) CROSS JOIN LATERAL crm_resolve_messenger_page(p.id) r ORDER BY p.id`;
  if (!live.length) return 0;
  const hash = createHash('sha256').update(raw).digest('hex');
  await getWorkerPrisma().$transaction(async (tx) => {
    for (const { page_id: pageId, messenger_page_id: messengerPageId } of live) {
      const receipt: MessengerReceipt = { messengerPageId, pageId, events: pages.get(pageId)! };
      const body = JSON.stringify(receipt, (_key, value) => (typeof value === 'string' ? cleanText(value) : value));
      const [{ id }] = await tx.$queryRaw<{ id: string }[]>`
        INSERT INTO webhook_receipts(provider,dedupe_key,payload)
        VALUES(${MESSENGER_WEBHOOK_PROVIDER},${`${MESSENGER_WEBHOOK_PROVIDER}:${hash}:${pageId}`},${body}::jsonb)
        ON CONFLICT(dedupe_key) DO UPDATE SET dedupe_key=EXCLUDED.dedupe_key RETURNING id::text AS id`;
      await tx.$executeRaw`INSERT INTO jobs(type,payload,dedupe_key,max_attempts)
        VALUES(${MESSENGER_WEBHOOK_JOB},${JSON.stringify({ receiptId: id })}::jsonb,${`msgrwebhook:${id}`},${LONG_RETRY_ATTEMPTS})
        ON CONFLICT(dedupe_key) DO NOTHING`;
    }
  });
  return live.length;
}
