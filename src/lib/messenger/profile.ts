// v2.3-f: the messenger.profile_fetch job: the display name of a new Messenger contact, nothing else of the profile. The contact
// takes it only while it has no name, so one that staff typed stays. Without a name (Meta has not approved Business Asset User
// Profile Access, or the person has no profile) both stay empty: the screens then say "Facebook user" in the reader's language.
import { lockMessengerSender } from '@/lib/contacts/identity-link';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { readToken } from '@/lib/instagram/connection';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { messengerEnabled } from './config';
import { getPersonName } from './graph';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** { accountId, identityId }. The Meta call never runs inside a transaction; Meta's codes are logged, never an id or a name. */
export async function handleProfileFetchJob(accountId: string, payload: Record<string, unknown>): Promise<void> {
  if (!messengerEnabled()) return;
  const identityId = payload.identityId;
  if (typeof identityId !== 'string' || !UUID.test(identityId)) throw new Error('Invalid job identifier');
  const [target] = await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<{ psid: string; enc: string | null }[]>`
    SELECT i.external_id AS psid, p.page_token_enc AS enc FROM contact_channel_identities i
    JOIN messenger_pages p ON p.account_id=i.account_id AND p.id=i.messenger_page_id AND p.status='active'
    WHERE i.account_id=${accountId}::uuid AND i.id=${identityId}::uuid AND i.display_name IS NULL`, getWorkerPrisma());
  const token = target && readToken({ access_token_enc: target.enc });
  if (!token) return;
  const name = await getPersonName(target.psid, token).catch((error: unknown) => {
    // Refused: the contact stays without a name and a later message asks again. Anything else is the job's to retry.
    if (!(error instanceof MetaApiError) || error.httpStatus < 400 || error.httpStatus >= 500) throw error;
    console.warn('[messenger] profile read refused', { status: error.httpStatus, code: error.code, subcode: error.subcode });
    return null;
  });
  if (!name) return;
  await withTenant({ accountId, role: 'owner' }, async (tx) => {
    // The locks of a merge, a link and an erasure in their order, before the first change. The contact is the one the identity is on now:
    // it can have moved, or be gone, while Meta answered.
    const [sender] = await tx.$queryRaw<{ page: string; psid: string }[]>`SELECT messenger_page_id::text AS page, external_id AS psid
      FROM contact_channel_identities WHERE account_id=${accountId}::uuid AND id=${identityId}::uuid AND messenger_page_id IS NOT NULL`;
    if (!sender) return;
    await lockMessengerSender(tx, sender.page, sender.psid);
    const [contact] = await tx.$queryRaw<{ id: string }[]>`SELECT ct.id::text AS id FROM contact_channel_identities i
      JOIN contacts ct ON ct.account_id=i.account_id AND ct.id=i.contact_id
      WHERE i.account_id=${accountId}::uuid AND i.id=${identityId}::uuid FOR NO KEY UPDATE OF ct`;
    if (!contact) return;
    await tx.$executeRaw`UPDATE contact_channel_identities SET display_name=${name} WHERE account_id=${accountId}::uuid AND id=${identityId}::uuid`;
    await tx.$executeRaw`UPDATE contacts SET name=${name}, updated_at=now()
      WHERE account_id=${accountId}::uuid AND id=${contact.id}::uuid AND COALESCE(btrim(name),'')=''`;
  }, getWorkerPrisma());
}
