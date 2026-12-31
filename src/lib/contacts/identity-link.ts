// Staff linking of channel identities (Phase 11, CRM-02). Identities are never
// linked automatically: not by phone, name, username, email or picture. A link
// is an audited admin decision that moves an Instagram or Messenger (v2.3-f)
// identity, and its conversation, to another contact. A Messenger identity is known
// by (Facebook Page, Page-scoped id) only: the same person on another Page is another identity. Both conversation histories are
// kept, and the move can be undone (unlink). Runs on the app role inside the
// caller's tenant transaction, so RLS decides who may write: identities and
// link history are admin-only writes (20261109100500_contact_channel_identities).
import { Prisma } from '@prisma/client';
import type { AccountRole } from '@/lib/auth/roles';
import { hasMinRole } from '@/lib/auth/roles';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { INSTAGRAM_PHOTO_PATTERN } from '@/lib/instagram/profile-photo';
import { FIRST_MESSAGE_CHARS } from './first-message';
import { CONSENT_COLUMNS, customKeywords, endChannelRunsTx, readConsentSettings } from './channel-consent';
import { consentKeyword, type ConsentKeyword } from './consent';
import { withConsentSource, type ConsentSource } from './consent-events';
import { consentChannels, stopSentAt, type OrderedChannel } from './consent-order';
import { readWhatsAppConsentSettings } from './consent-settings';

export type IdentityLinkErrorCode = 'identity_conflict' | 'identity_busy' | 'not_found' | 'forbidden' | 'invalid_request';

export class IdentityLinkError extends Error {
  constructor(readonly code: IdentityLinkErrorCode) {
    super(`Identity link: ${code}`);
    this.name = 'IdentityLinkError';
  }
}

export interface IdentityLinkActor {
  accountId: string;
  userId: string;
  role: AccountRole;
}

export type IdentityChannel = 'instagram' | 'messenger';

export interface ContactIdentityView {
  id: string;
  channel: IdentityChannel;
  /** Set for an Instagram identity. */
  instagramAccountId: string | null;
  /** Set for a Messenger identity: messenger_pages.id. */
  messengerPageId: string | null;
  username: string | null;
  displayName: string | null;
  createdAt: Date;
  /** The identity came to this contact by a staff link, so it can be moved back. */
  canUnlink: boolean;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const IDENTITY_NOTE_MAX = 200;

const tenant = (actor: IdentityLinkActor) => ({ accountId: actor.accountId, userId: actor.userId, role: actor.role });

function requireAdmin(actor: IdentityLinkActor): void {
  if (!hasMinRole(actor.role, 'admin')) throw new IdentityLinkError('forbidden');
}

function normaliseNote(note: string | null | undefined): string | null {
  if (note === null || note === undefined) return null;
  if (typeof note !== 'string') throw new IdentityLinkError('invalid_request');
  const value = note.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  if ([...value].length > IDENTITY_NOTE_MAX) throw new IdentityLinkError('invalid_request');
  return value || null;
}

/** The Instagram and Messenger identities of a contact (any member may read them). */
export async function listContactIdentities(actor: IdentityLinkActor, contactId: string): Promise<ContactIdentityView[]> {
  if (!UUID.test(contactId)) throw new IdentityLinkError('not_found');
  return withTenant(tenant(actor), async (tx) => {
    const rows = await tx.$queryRaw<{ id: string; channel: IdentityChannel; instagram_account_id: string | null; messenger_page_id: string | null;
      username: string | null; display_name: string | null; created_at: Date; last_kind: string | null; last_to: string | null }[]>(Prisma.sql`
      SELECT i.id::text AS id, i.channel, i.instagram_account_id::text AS instagram_account_id,
        i.messenger_page_id::text AS messenger_page_id, i.username, i.display_name, i.created_at,
        l.kind AS last_kind, l.to_contact_id::text AS last_to
      FROM contact_channel_identities i
      LEFT JOIN LATERAL (SELECT kind, to_contact_id FROM contact_identity_links h
        WHERE h.account_id=i.account_id AND h.identity_id=i.id ORDER BY h.created_at DESC, h.id DESC LIMIT 1) l ON true
      WHERE i.account_id=${actor.accountId}::uuid AND i.contact_id=${contactId}::uuid
      ORDER BY i.created_at, i.id`);
    // No identities: answer an unknown or another workspace's contact as not found, not as an empty list.
    if (!rows.length) {
      const found = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
        SELECT id::text AS id FROM contacts WHERE account_id=${actor.accountId}::uuid AND id=${contactId}::uuid`);
      if (!found.length) throw new IdentityLinkError('not_found');
    }
    return rows.map((row) => ({
      id: row.id,
      channel: row.channel,
      instagramAccountId: row.instagram_account_id,
      messengerPageId: row.messenger_page_id,
      username: row.username,
      displayName: row.display_name,
      createdAt: new Date(row.created_at),
      canUnlink: row.last_kind === 'link' && row.last_to === contactId,
    }));
  });
}

interface LockedIdentity {
  id: string;
  contact_id: string;
  channel: IdentityChannel;
  instagram_account_id: string | null;
  messenger_page_id: string | null;
  username: string | null;
  display_name: string | null;
}

/**
 * The transaction lock that serialises everything done to one Instagram sender
 * (instagram account, IGSID): webhook ingest (process-webhook resolveThread)
 * and staff link/unlink. Both take it before any row lock, so they cannot
 * deadlock, and ingest never resolves a thread from an identity a link is moving.
 */
export async function lockInstagramSender(tx: TenantTransaction, instagramAccountId: string, igsid: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`igsid:${instagramAccountId.toLowerCase()}:${igsid}`}))`;
}

/** The same lock for one Messenger sender (messenger_pages.id, Page-scoped id): webhook ingest, link/unlink and merge (merge.ts). */
export async function lockMessengerSender(tx: TenantTransaction, messengerPageId: string, psid: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`msgr:${messengerPageId.toLowerCase()}:${psid}`}))`;
}

/**
 * Takes the sender lock of an identity before any row lock. An identity's
 * (account or Page, sender id) never changes, so the unlocked read is safe;
 * another workspace's id is not found.
 */
async function lockSenderOf(tx: TenantTransaction, accountId: string, identityId: string): Promise<void> {
  const [row] = await tx.$queryRaw<{ instagram_account_id: string | null; messenger_page_id: string | null; external_id: string }[]>(Prisma.sql`
    SELECT instagram_account_id::text AS instagram_account_id, messenger_page_id::text AS messenger_page_id, external_id FROM contact_channel_identities
    WHERE account_id=${accountId}::uuid AND id=${identityId}::uuid`);
  if (!row) throw new IdentityLinkError('not_found');
  if (row.messenger_page_id) await lockMessengerSender(tx, row.messenger_page_id, row.external_id);
  else await lockInstagramSender(tx, row.instagram_account_id!, row.external_id);
}

/** Locks the identity; another workspace's id, or one not on `contactId`, is not found. */
async function lockIdentity(tx: TenantTransaction, accountId: string, identityId: string, contactId: string): Promise<LockedIdentity> {
  const [identity] = await tx.$queryRaw<LockedIdentity[]>(Prisma.sql`
    SELECT id::text AS id, contact_id::text AS contact_id, channel, instagram_account_id::text AS instagram_account_id,
      messenger_page_id::text AS messenger_page_id, username, display_name
    FROM contact_channel_identities WHERE account_id=${accountId}::uuid AND id=${identityId}::uuid FOR UPDATE`);
  if (!identity || identity.contact_id !== contactId) throw new IdentityLinkError('not_found');
  return identity;
}

/** Locks both contacts in id order (no deadlock between opposite moves); returns the ids found. */
async function lockContacts(tx: TenantTransaction, accountId: string, ids: string[]): Promise<Set<string>> {
  const rows = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
    SELECT id::text AS id FROM contacts WHERE account_id=${accountId}::uuid
      AND id IN (${Prisma.join(ids.map((id) => Prisma.sql`${id}::uuid`))}) ORDER BY id FOR UPDATE`);
  return new Set(rows.map((row) => row.id));
}

/** What last set this state of the channel on the contact, by its consent history. */
async function lastSource(tx: TenantTransaction, accountId: string, channel: IdentityChannel, contactId: string, state: 'opted_in' | 'opted_out'): Promise<ConsentSource> {
  const [last] = await tx.$queryRaw<{ source: ConsentSource }[]>(Prisma.sql`
    SELECT source FROM contact_consent_events WHERE account_id=${accountId}::uuid AND contact_id=${contactId}::uuid
      AND channel=${channel} AND kind='marketing' AND state=${state} ORDER BY created_at DESC, id DESC LIMIT 1`);
  return last?.source ?? 'system';
}

/**
 * The last STOP or START the customer sent in the contact's chats on this channel, or only in the one on `place` (its Instagram
 * account or Facebook Page). A contact can have several, and the consent on it does not say whose word it was; a STOP while it was
 * opted out already leaves no other trace there. `'any'`: in all its chats, for a workspace whose STOP and START count on every
 * channel. A STOP or START counts by what consent-order.ts kept of it, or by its text. `at` of a START: when it was handled, or else sent.
 */
async function lastWord(tx: TenantTransaction, accountId: string, contactId: string, channel: IdentityChannel | 'any', place?: string | null): Promise<{ word: ConsentKeyword; at: Date } | null> {
  const [instagram, whatsapp] = [await readConsentSettings(tx, accountId), await readWhatsAppConsentSettings(tx, accountId)];
  // Messenger has the built-in words only.
  const own = channel === 'messenger' ? null : channel === 'instagram' ? customKeywords(instagram)
    : { optOut: [...instagram.opt_out_keywords, ...whatsapp.opt_out_keywords], optIn: [...instagram.opt_in_keywords, ...whatsapp.opt_in_keywords] };
  const rows = await tx.$queryRaw<{ text: string; at: Date; stop: boolean; start: boolean; edited: boolean }[]>(Prisma.sql`
    SELECT m.content_text AS text, COALESCE(i.created_at, m.created_at) AS at, s.message_id IS NOT NULL AS stop,
      i.message_id IS NOT NULL AS start, m.edited_by_customer_at IS NOT NULL AS edited
    FROM conversations c JOIN messages m ON m.account_id=c.account_id AND m.conversation_id=c.id
      LEFT JOIN inbound_action_steps s ON s.account_id=m.account_id AND s.message_id=m.id AND s.stage='consent_opt_out' AND s.status='completed'
      LEFT JOIN inbound_action_steps i ON i.account_id=m.account_id AND i.message_id=m.id AND i.stage='consent_opt_in' AND i.status='completed'
    WHERE c.account_id=${accountId}::uuid AND c.contact_id=${contactId}::uuid
      ${channel === 'any' ? Prisma.empty : Prisma.sql`AND c.channel=${channel}`}
      ${place ? Prisma.sql`AND COALESCE(c.instagram_account_id, c.messenger_page_id)=${place}::uuid` : Prisma.empty}
      AND m.sender_type='customer' AND (s.message_id IS NOT NULL OR i.message_id IS NOT NULL
        OR (m.content_type='text' AND m.interactive_reply_id IS NULL AND char_length(m.content_text) <= 200))
    ORDER BY CASE WHEN s.message_id IS NOT NULL THEN ${stopSentAt} ELSE m.created_at END DESC, m.arrival_sequence DESC`);
  for (const row of rows) {
    const word = row.stop ? 'opt_out' : row.start ? 'opt_in' : consentKeyword(row.text, own);
    // An edit never opts in.
    if (word && !(word === 'opt_in' && row.edited && !row.start)) return { word, at: row.at };
  }
  return null;
}

/**
 * The way back of an undone link: the person's own START after the link lifts the STOP from before it on the original contact too,
 * unless the other contact is opted out again. A START somebody else sent there, or a member's switch, does not count for them.
 */
async function carryOptIn(tx: TenantTransaction, accountId: string, channel: IdentityChannel, linkId: string, fromContactId: string, toContactId: string, startedAt: Date): Promise<void> {
  const column = CONSENT_COLUMNS[channel];
  await withConsentSource(tx, 'keyword', () => tx.$executeRaw(Prisma.sql`
    UPDATE contacts t SET ${column.out}=NULL, ${column.in}=${startedAt}, updated_at=now()
    FROM contacts f JOIN contact_identity_links l ON l.account_id=f.account_id AND l.id=${linkId}::uuid
    WHERE t.account_id=${accountId}::uuid AND t.id=${toContactId}::uuid AND f.account_id=t.account_id AND f.id=${fromContactId}::uuid
      AND f.${column.out} IS NULL AND t.${column.out} < l.created_at AND l.created_at < ${startedAt}`));
}

/** The original contact was not opted out and the other one was already before the link: that STOP is not this person's. */
async function optOutIsTheirs(tx: TenantTransaction, accountId: string, channel: IdentityChannel, linkId: string, contactId: string, originalId: string): Promise<boolean> {
  const { out } = CONSENT_COLUMNS[channel];
  const [row] = await tx.$queryRaw<{ found: boolean }[]>(Prisma.sql`
    SELECT EXISTS(SELECT 1 FROM contacts f JOIN contact_identity_links l ON l.account_id=f.account_id AND l.id=${linkId}::uuid
      JOIN contacts t ON t.account_id=f.account_id AND t.id=${originalId}::uuid
      WHERE f.account_id=${accountId}::uuid AND f.id=${contactId}::uuid AND f.${out} < l.created_at
        AND t.${out} IS NULL) AS found`);
  return row.found;
}

/**
 * After an undone link: the opt-out this very link put on the contact (its history row is of the link's transaction) goes again.
 * It stays when anything says the contact is opted out itself: a WhatsApp opt-out, a STOP as the last word in its own chats, or
 * another chat of the channel linked to it that came from a contact which is opted out, or is gone (merged).
 */
async function liftCarriedOptOut(tx: TenantTransaction, accountId: string, channel: IdentityChannel, linkId: string, contactId: string): Promise<void> {
  if ((await lastWord(tx, accountId, contactId, channel))?.word === 'opt_out') return;
  const { out } = CONSENT_COLUMNS[channel];
  await withConsentSource(tx, 'agent', () => tx.$executeRaw(Prisma.sql`
    UPDATE contacts t SET ${out}=NULL, updated_at=now() FROM contact_identity_links l
    WHERE t.account_id=${accountId}::uuid AND t.id=${contactId}::uuid AND l.account_id=t.account_id AND l.id=${linkId}::uuid
      AND t.opted_out_at IS NULL AND t.${out} < l.created_at
      AND EXISTS (SELECT 1 FROM contact_consent_events e WHERE e.account_id=t.account_id AND e.contact_id=t.id
        AND e.channel=${channel} AND e.state='opted_out' AND e.created_at=l.created_at)
      AND NOT EXISTS (SELECT 1 FROM contact_channel_identities i
        JOIN LATERAL (SELECT h.kind, h.from_contact_id FROM contact_identity_links h WHERE h.account_id=i.account_id AND h.identity_id=i.id
          ORDER BY h.created_at DESC, h.id DESC LIMIT 1) h ON h.kind='link'
        LEFT JOIN contacts f ON f.account_id=i.account_id AND f.id=h.from_contact_id
        WHERE i.account_id=t.account_id AND i.contact_id=t.id AND i.channel=${channel} AND (f.id IS NULL OR f.${out} IS NOT NULL))`));
}

/**
 * After an undone link: the opt-out the contact had when linked, lifted since only by a START of the person who leaves (`startedAt`),
 * is theirs again. Not when a START in their own chats came after the link, or the last change is not a customer's word.
 */
async function restoreOptOut(tx: TenantTransaction, accountId: string, channel: IdentityChannel, linkId: string, contactId: string, linkedAt: Date, startedAt: Date): Promise<void> {
  if (startedAt <= linkedAt) return;
  const { all_channels: all } = await readWhatsAppConsentSettings(tx, accountId);
  const own = await lastWord(tx, accountId, contactId, all ? 'any' : channel);
  if (own?.word === 'opt_in' && own.at > linkedAt) return;
  for (const name of consentChannels(channel, all)) await restoreOptOutOn(tx, accountId, name, linkId, contactId);
}

async function restoreOptOutOn(tx: TenantTransaction, accountId: string, channel: OrderedChannel, linkId: string, contactId: string): Promise<void> {
  const out = channel === 'whatsapp' ? Prisma.raw('opted_out_at') : CONSENT_COLUMNS[channel].out;
  const events = Prisma.sql`FROM contact_consent_events e WHERE e.account_id=t.account_id AND e.contact_id=t.id AND e.channel=${channel} AND e.kind='marketing'`;
  // The first change since the link opted in, so the contact was opted out until then; the last one is no choice of a member.
  const restored = await withConsentSource(tx, 'keyword', () => tx.$executeRaw(Prisma.sql`
    UPDATE contacts t SET ${out}=COALESCE((SELECT max(e.created_at) ${events} AND e.state='opted_out' AND e.created_at < l.created_at), l.created_at),
      ${channel === 'whatsapp' ? Prisma.sql`opt_out_source='keyword',` : Prisma.empty} updated_at=now()
    FROM contact_identity_links l
    WHERE t.account_id=${accountId}::uuid AND t.id=${contactId}::uuid AND l.account_id=t.account_id AND l.id=${linkId}::uuid AND t.${out} IS NULL
      AND EXISTS (SELECT 1 FROM (SELECT DISTINCT first_value(e.state || e.source) OVER (ORDER BY e.created_at, e.id) AS first,
          first_value(e.state || e.source) OVER (ORDER BY e.created_at DESC, e.id DESC) AS last ${events} AND e.created_at >= l.created_at) h
        WHERE h.first='opted_inkeyword' AND h.last='opted_inkeyword')`));
  if (restored && channel !== 'whatsapp') await endChannelRunsTx(tx, accountId, contactId, channel);
}

/**
 * A person's STOP on Instagram or Messenger goes with them, or the bots would answer them under the other contact. The contact they leave keeps
 * it too, and an opt-out the target already has stays (but see carryOptIn). It stays behind only when the target sent START after that STOP and nothing
 * was written to the moved side since: the first opt-out time says nothing of a second STOP. The history names the first source,
 * so a START sent after the STOP and handled after the move still counts. As after any STOP, what runs on that channel for the
 * target ends. Before the chats move; both contacts are locked.
 */
async function carryOptOut(tx: TenantTransaction, accountId: string, channel: IdentityChannel, fromContactId: string, toContactId: string): Promise<void> {
  const column = CONSENT_COLUMNS[channel];
  const ownStart = (await lastSource(tx, accountId, channel, toContactId, 'opted_in')) === 'keyword';
  const carried = await withConsentSource(tx, await lastSource(tx, accountId, channel, fromContactId, 'opted_out'), () => tx.$executeRaw(Prisma.sql`
    UPDATE contacts t SET ${column.out}=f.${column.out}, updated_at=now() FROM contacts f
    WHERE t.account_id=${accountId}::uuid AND t.id=${toContactId}::uuid AND t.${column.out} IS NULL
      AND f.account_id=t.account_id AND f.id=${fromContactId}::uuid AND f.${column.out} IS NOT NULL
      AND (t.${column.in} IS NULL OR NOT ${ownStart}::boolean OR t.${column.in} <= f.${column.out} OR EXISTS (
        SELECT 1 FROM conversations c JOIN messages m ON m.account_id=c.account_id AND m.conversation_id=c.id
        WHERE c.account_id=f.account_id AND c.contact_id=f.id AND c.channel=${channel} AND m.sender_type='customer'
          AND m.created_at >= t.${column.in}))`));
  if (carried) await endChannelRunsTx(tx, accountId, toContactId, channel);
}

/**
 * Moves the identity and its conversation from `fromContactId` to
 * `toContactId`, after the conflict and busy checks. The conversation keeps
 * every message and an opt-out on its channel goes along (not with `keepOptOut`); nothing is sent and no WhatsApp row is touched. The contact it
 * leaves loses its Instagram photo (never one set another way), which may show
 * this person; one that keeps another Instagram identity gets its own again
 * from the photo refresh (lib/instagram/profile-photo.ts).
 */
async function moveIdentity(tx: TenantTransaction, actor: IdentityLinkActor, identity: LockedIdentity,
  fromContactId: string, toContactId: string, keepOptOut = false): Promise<void> {
  const accountId = actor.accountId;
  // The target may not already hold this Instagram account or Facebook Page: the conversation key
  // (contact, account or Page) is unique and a send picks the contact's identity on it.
  const messenger = identity.channel === 'messenger';
  const place = messenger ? Prisma.sql`messenger_page_id=${identity.messenger_page_id}::uuid`
    : Prisma.sql`instagram_account_id=${identity.instagram_account_id}::uuid`;
  const chat = messenger ? Prisma.sql`channel='messenger' AND ${place}` : Prisma.sql`channel='instagram' AND ${place}`;
  const [conflict] = await tx.$queryRaw<{ found: boolean }[]>(Prisma.sql`
    SELECT (EXISTS(SELECT 1 FROM conversations WHERE account_id=${accountId}::uuid AND contact_id=${toContactId}::uuid
        AND ${chat})
      OR EXISTS(SELECT 1 FROM contact_channel_identities WHERE account_id=${accountId}::uuid AND contact_id=${toContactId}::uuid
        AND ${place})) AS found`);
  if (conflict?.found) throw new IdentityLinkError('identity_conflict');
  const conversations = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
    SELECT id::text AS id FROM conversations WHERE account_id=${accountId}::uuid AND contact_id=${fromContactId}::uuid
      AND ${chat} FOR UPDATE`);
  const conversationIds = conversations.map((row) => row.id);
  if (conversationIds.length) {
    // An active run is keyed by (contact, conversation); moving the conversation would orphan it.
    // So would an inbound.actions job still pending or running with the old contact for this
    // conversation: it could start a run or write tags/consent under that contact after the move.
    // Ingest queues that job while holding the conversation row lock taken above, so a job that
    // committed first is seen here, and a later delivery already sees the new contact.
    const ids = Prisma.join(conversationIds.map((id) => Prisma.sql`${id}::uuid`));
    const [busy] = await tx.$queryRaw<{ found: boolean }[]>(Prisma.sql`
      SELECT (EXISTS(SELECT 1 FROM flow_runs WHERE account_id=${accountId}::uuid AND status='active' AND conversation_id IN (${ids}))
        OR EXISTS(SELECT 1 FROM jobs WHERE tenant_id=${accountId}::uuid AND type='inbound.actions'
          AND status IN ('pending','running') AND payload->>'conversationId' IN (${Prisma.join(conversationIds)}))) AS found`);
    if (busy?.found) throw new IdentityLinkError('identity_busy');
  }
  if (!keepOptOut) await carryOptOut(tx, accountId, identity.channel, fromContactId, toContactId);
  await tx.$executeRaw(Prisma.sql`UPDATE contact_channel_identities SET contact_id=${toContactId}::uuid, updated_at=now()
    WHERE account_id=${accountId}::uuid AND id=${identity.id}::uuid`);
  if (conversationIds.length)
    await tx.$executeRaw(Prisma.sql`UPDATE conversations SET contact_id=${toContactId}::uuid, updated_at=now()
      WHERE account_id=${accountId}::uuid AND id IN (${Prisma.join(conversationIds.map((id) => Prisma.sql`${id}::uuid`))})
        AND ${chat}`);
  // The chat's words and what was written after a member's opt-out go with it: the first message kept for the segment rule (S7c) does not
  // stay on the contact it leaves, and an opt-in for many contacts (S7a, bulk.ts) no longer clears that opt-out, as when a chat is deleted.
  if (conversationIds.length)
    await tx.$executeRaw(Prisma.sql`UPDATE contacts c SET opt_out_by_member_at=NULL,
        first_message_text=CASE WHEN EXISTS (SELECT 1 FROM messages m WHERE m.account_id=c.account_id AND m.conversation_id=ANY(${conversationIds}::uuid[])
          AND m.sender_type='customer' AND left(m.content_text, ${FIRST_MESSAGE_CHARS}::int)=c.first_message_text) THEN NULL ELSE c.first_message_text END
      WHERE c.account_id=${accountId}::uuid AND c.id=${fromContactId}::uuid AND (c.opt_out_by_member_at IS NOT NULL OR c.first_message_text IS NOT NULL)`);
  if (!messenger) await tx.$executeRaw(Prisma.sql`UPDATE contacts SET avatar_url=NULL
    WHERE account_id=${accountId}::uuid AND id=${fromContactId}::uuid AND avatar_url ~ ${INSTAGRAM_PHOTO_PATTERN}`);
}

async function recordDecision(tx: TenantTransaction, actor: IdentityLinkActor, kind: 'link' | 'unlink', identityId: string,
  fromContactId: string, toContactId: string, note: string | null): Promise<string> {
  const [row] = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
    INSERT INTO contact_identity_links(account_id,identity_id,from_contact_id,to_contact_id,kind,basis,note,decided_by_user_id)
    VALUES(${actor.accountId}::uuid,${identityId}::uuid,${fromContactId}::uuid,${toContactId}::uuid,${kind},'staff_decision',${note},
      ${actor.userId}::uuid)
    RETURNING id::text AS id`);
  // Ids only: no names, usernames or note text in the audit log.
  await tx.$executeRaw(Prisma.sql`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
    VALUES(${actor.accountId}::uuid,${actor.userId}::uuid,${kind === 'link' ? 'contact.identity_link' : 'contact.identity_unlink'},
      ${identityId},${JSON.stringify({ link_id: row.id, from_contact_id: fromContactId, to_contact_id: toContactId })}::jsonb)`);
  return row.id;
}

/** Admin: move an identity (and its conversation) from `contactId` to `targetContactId`. */
export async function linkIdentity(actor: IdentityLinkActor,
  input: { contactId: string; identityId: string; targetContactId: string; note?: string | null }): Promise<{ linkId: string }> {
  requireAdmin(actor);
  const note = normaliseNote(input.note);
  if (![input.contactId, input.identityId, input.targetContactId].every((id) => typeof id === 'string' && UUID.test(id)))
    throw new IdentityLinkError('not_found');
  if (input.contactId.toLowerCase() === input.targetContactId.toLowerCase()) throw new IdentityLinkError('invalid_request');
  return withTenant(tenant(actor), async (tx) => {
    await lockSenderOf(tx, actor.accountId, input.identityId);
    const found = await lockContacts(tx, actor.accountId, [input.contactId, input.targetContactId]);
    if (!found.has(input.contactId.toLowerCase()) || !found.has(input.targetContactId.toLowerCase())) throw new IdentityLinkError('not_found');
    const identity = await lockIdentity(tx, actor.accountId, input.identityId, input.contactId.toLowerCase());
    await moveIdentity(tx, actor, identity, identity.contact_id, input.targetContactId.toLowerCase());
    const linkId = await recordDecision(tx, actor, 'link', identity.id, identity.contact_id, input.targetContactId.toLowerCase(), note);
    return { linkId };
  });
}

/**
 * Admin: undo the latest link of an identity on `contactId`. It goes back to
 * the contact it came from, or to a new phone-less contact when that one was
 * deleted since.
 */
export async function unlinkIdentity(actor: IdentityLinkActor,
  input: { contactId: string; identityId: string; note?: string | null }): Promise<{ linkId: string; contactId: string }> {
  requireAdmin(actor);
  const note = normaliseNote(input.note);
  if (![input.contactId, input.identityId].every((id) => typeof id === 'string' && UUID.test(id))) throw new IdentityLinkError('not_found');
  const contactId = input.contactId.toLowerCase();
  return withTenant(tenant(actor), async (tx) => {
    await lockSenderOf(tx, actor.accountId, input.identityId);
    const found = await lockContacts(tx, actor.accountId, [contactId]);
    if (!found.has(contactId)) throw new IdentityLinkError('not_found');
    const identity = await lockIdentity(tx, actor.accountId, input.identityId, contactId);
    const [last] = await tx.$queryRaw<{ id: string; kind: string; from_contact_id: string; to_contact_id: string; created_at: Date }[]>(Prisma.sql`
      SELECT id::text AS id, kind, from_contact_id::text AS from_contact_id, to_contact_id::text AS to_contact_id, created_at FROM contact_identity_links
      WHERE account_id=${actor.accountId}::uuid AND identity_id=${identity.id}::uuid ORDER BY created_at DESC, id DESC LIMIT 1`);
    // Only an identity a staff member linked here can be unlinked; a first-seen identity has nowhere to go back to.
    if (!last || last.kind !== 'link' || last.to_contact_id !== contactId) throw new IdentityLinkError('invalid_request');
    let targetId = last.from_contact_id;
    const back = await lockContacts(tx, actor.accountId, [targetId]);
    if (!back.has(targetId)) {
      // Only the profile's display name may become the contact name. The username is an
      // identifier that masking hides, so it is never copied into contacts.name.
      const [created] = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
        INSERT INTO contacts(account_id,user_id,phone,name)
        VALUES(${actor.accountId}::uuid,${actor.userId}::uuid,'',${identity.display_name})
        RETURNING id::text AS id`);
      targetId = created.id;
    }
    const { channel } = identity;
    const word = await lastWord(tx, actor.accountId, contactId, channel, identity.messenger_page_id ?? identity.instagram_account_id);
    if (word?.word === 'opt_in') await carryOptIn(tx, actor.accountId, channel, last.id, contactId, targetId, word.at);
    const theirs = word?.word !== 'opt_out' && await optOutIsTheirs(tx, actor.accountId, channel, last.id, contactId, last.from_contact_id);
    await moveIdentity(tx, actor, identity, contactId, targetId, theirs);
    await liftCarriedOptOut(tx, actor.accountId, channel, last.id, contactId);
    if (word?.word === 'opt_in') await restoreOptOut(tx, actor.accountId, channel, last.id, contactId, last.created_at, word.at);
    const linkId = await recordDecision(tx, actor, 'unlink', identity.id, contactId, targetId, note);
    return { linkId, contactId: targetId };
  });
}
