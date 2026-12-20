// v2.4-f: personal web form links. A flow button whose tracked link (/r/<token>) points at this app's own
// /f/<key> gets a signed ref naming the run's contact and the conversation the link was sent in, so the form
// opens that contact's draft (and may get the one reminder there). Anything else, the switch off, a form of
// another workspace or any failure: the URL is returned unchanged (the form then opens anonymously).
import { appOrigin } from '@/lib/broadcasts/tracking';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { PUBLIC_KEY, webFormsEnabled } from './config';
import { signFormRef } from './ref';

export interface FlowLinkHit { account_id: string; link_id: string; flow_run_id: string; url: string }

const FORM_PATH = /^\/f\/([a-z0-9]{12})$/;

export async function withWebFormRef(hit: FlowLinkHit, now = new Date()): Promise<string> {
  if (!webFormsEnabled()) return hit.url;
  try {
    const url = new URL(hit.url);
    const match = FORM_PATH.exec(url.pathname);
    if (url.origin !== appOrigin() || !match || !PUBLIC_KEY.test(match[1])) return hit.url;
    const row = await withTenant({ accountId: hit.account_id, role: 'owner' }, async (tx) => {
      const [form] = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM web_forms
        WHERE account_id=${hit.account_id}::uuid AND public_key=${match[1]}`;
      if (!form) return null;
      const [link] = await tx.$queryRaw<{ contact_id: string | null; conversation_id: string | null }[]>`
        SELECT COALESCE(l.contact_id, r.contact_id)::text AS contact_id, COALESCE(l.conversation_id, r.conversation_id)::text AS conversation_id
        FROM flow_tracked_links l LEFT JOIN flow_runs r ON r.account_id=l.account_id AND r.id=l.flow_run_id
        WHERE l.account_id=${hit.account_id}::uuid AND l.id=${hit.link_id}::uuid`;
      return link?.contact_id && link.conversation_id ? { formId: form.id, contactId: link.contact_id, conversationId: link.conversation_id } : null;
    }, getWorkerPrisma());
    if (!row) return hit.url;
    url.searchParams.set('r', signFormRef(row, now));
    return url.toString();
  } catch {
    return hit.url;
  }
}
