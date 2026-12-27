import { Prisma } from '@prisma/client';
import { areaRole, type RoleHolder } from '@/lib/auth/custom-roles';
import { ticketVisibleSql } from '@/lib/customer-tickets/core';
import { customerTicketsEnabled } from '@/lib/customer-tickets/flag';
import type { TicketStatus } from '@/lib/customer-tickets/types';
import type { TenantTransaction } from '@/lib/db/tenant';
import { contactMatchSql } from '@/lib/search/contacts';
import { containsPattern } from '@/lib/search/normalise';
import type { ConversationChannel } from '@/types';
import { conversationVisibleSql, SESSION_ROLE_SQL, SESSION_USER_SQL } from './inbox-scope';
import { displayPhone, maskPhonesInText, PHONE_IN_TEXT } from './masking';
import { classifyMaskedPhoneSearch, loadPhoneMask } from './masking-apply';
import { containsSnippet, stripSnippetMarkers } from './search-snippet';

/**
 * People, private notes and tickets of the inbox search (GET /api/inbox/search/records, A03 195), beside the message
 * search in search.ts. Every hit names a chat the member may see (conversationVisibleSql); without one there is no hit.
 * Runs inside the caller's withTenant transaction; RLS and the explicit account_id both scope it. The search text and
 * what it finds are customer content: never logged.
 */

/** At most this many people, notes and tickets each. */
export const RECORD_SEARCH_LIMIT = 5;
/** For the whole search, not for each of its queries. */
const TIMEOUT_MS = 5_000;

interface Hit {
  conversation_id: string;
  /** The contact's name, or their number as this member may see it; null without either. */
  contact_name: string | null;
}
export interface PersonHit extends Hit {
  contact_id: string;
  channel: ConversationChannel;
  /** Masked for a member with masked numbers, who gets no email and no username. */
  phone: string | null;
  email: string | null;
  /** Instagram username, else WhatsApp username, without '@'. */
  username: string | null;
}
export interface NoteHit extends Hit {
  note_id: string;
  /** A note on the chat, or on its contact (then conversation_id is the contact's newest visible chat). */
  kind: 'chat' | 'contact';
  /** The match is between SNIPPET_START and SNIPPET_END (search-snippet.ts); show it as text. */
  snippet: string;
  created_at: string | null;
}
export interface TicketHit extends Hit {
  ticket_id: string;
  number: number;
  subject: string;
  status: TicketStatus;
}
export interface RecordSearchResult { people: PersonHit[]; notes: NoteHit[]; tickets: TicketHit[] }

export type RecordSearchContext = RoleHolder & { accountId: string; userId: string };

/** Every channel a chat can have (a new one fails the type check here). */
const CHANNELS = Object.keys({ whatsapp: true, instagram: true, webchat: true, messenger: true } satisfies Record<ConversationChannel, true>);

/**
 * SQL: the newest chat of the contact `contactId` that the member may see, as `chat` (id, channel). Join it to rows that
 * are already in order (a subquery with ORDER BY), so it runs only until the limit is reached, not for every match. The indexes
 * on a chat's contact are one per channel: naming each channel lets PostgreSQL use them instead of reading every chat.
 */
const newestVisibleChat = (contactId: Prisma.Sql, accountId: string) => Prisma.sql`CROSS JOIN LATERAL (
  SELECT v.id, v.channel FROM conversations v
  WHERE v.account_id=${accountId}::uuid
    AND (${Prisma.join(CHANNELS.map((channel) => Prisma.sql`(v.channel=${Prisma.raw(`'${channel}'`)} AND v.contact_id=${contactId})`), ' OR ')})
    AND ${Prisma.raw(conversationVisibleSql('v'))}
  ORDER BY v.last_message_at DESC NULLS LAST, v.created_at DESC, v.id DESC LIMIT 1) chat`;

/** `query`: from normalizeMessageSearch. */
export async function searchInboxRecords(tx: TenantTransaction, ctx: RecordSearchContext, query: string): Promise<RecordSearchResult> {
  const { accountId } = ctx;
  const deadline = Date.now() + TIMEOUT_MS;
  // The time that is left goes to the next query; 1 ms stops it like any other timeout.
  const limitTime = () => tx.$queryRaw`SELECT set_config('statement_timeout', ${String(Math.max(1, deadline - Date.now()))}, true)`;
  const like = containsPattern(query);

  await limitTime();
  const mask = await loadPhoneMask(tx, ctx);
  // Masked: numbers inside notes and subjects are masked before anything else is done with the text, and cannot be searched:
  // a query with more digits than allowed skips the text, one with fewer matches only outside the numbers.
  const digits = mask ? classifyMaskedPhoneSearch(query).kind : 'text';
  const shown = (text: string) => (mask ? maskPhonesInText(stripSnippetMarkers(text).replace(/\s+/g, ' ')) : text);
  /** The database leaves the numbers out by the same rule; this settles characters that it and maskPhonesInText read differently. */
  const holdsQuery = (text: string) => digits === 'text' || shown(text).toLowerCase().includes(query.toLowerCase());
  // The query has single spaces where the text may have line breaks. A pattern: rewriting each text first takes ten times as long.
  const phrase = query.replace(/[\\^$.|?*+()[\]{}]/g, '\\$&').replace(/ /g, '\\s+');
  const has = (text: Prisma.Sql) => (query.includes(' ') ? Prisma.sql`${text} ~* ${phrase}` : Prisma.sql`${text} ILIKE ${like}`);
  const holds = (text: Prisma.Sql) => (digits === 'text' ? has(text)
    : Prisma.sql`CASE WHEN ${has(text)} THEN ${has(Prisma.sql`regexp_replace(${text}, ${PHONE_IN_TEXT.source}::text, '•', 'g')`)} ELSE FALSE END`);
  const nameOf = (row: { name: string | null; phone: string | null }) => row.name?.trim() || displayPhone(row.phone, mask) || null;

  await limitTime();
  const handle = containsPattern(query.replace(/^@/, ''));
  // Masked: by name only, not even by the last four digits, which contactMatchSql allows.
  const person = mask
    ? Prisma.sql`c.name ILIKE ${like}`
    : Prisma.sql`((TRUE ${contactMatchSql(query, false)}) OR c.email ILIKE ${like} OR c.wa_username ILIKE ${handle})`;
  const people = await tx.$queryRaw<{ id: string; name: string | null; phone: string | null; email: string | null; username: string | null;
    conversation_id: string; channel: ConversationChannel }[]>`
    SELECT c.id::text AS id, c.name, c.phone, c.email, chat.id::text AS conversation_id, chat.channel,
      COALESCE((SELECT i.username FROM contact_channel_identities i WHERE i.account_id=c.account_id AND i.contact_id=c.id
        AND i.channel='instagram' AND i.username IS NOT NULL ORDER BY (i.username ILIKE ${handle}) DESC, i.id LIMIT 1), c.wa_username) AS username
    FROM (SELECT c.id, c.account_id, c.name, c.phone, c.email, c.wa_username, c.created_at FROM contacts c
      WHERE c.account_id=${accountId}::uuid AND ${person} ORDER BY c.created_at DESC NULLS LAST, c.id DESC) c
      ${newestVisibleChat(Prisma.sql`c.id`, accountId)}
    ORDER BY c.created_at DESC NULLS LAST, c.id DESC LIMIT ${RECORD_SEARCH_LIMIT}`;

  await limitTime();
  // Notes on a contact belong to the contacts part of the app: not for a custom role without it.
  const contactNotes = areaRole(ctx, 'contacts') ? Prisma.sql`UNION ALL
    (SELECT n.id::text, 'contact', chat.id::text, ct.name, ct.phone, n.note_text, n.created_at
    FROM (SELECT m.id, m.account_id, m.contact_id, m.note_text, m.created_at FROM contact_notes m
      WHERE m.account_id=${accountId}::uuid AND ${holds(Prisma.sql`m.note_text`)} ORDER BY m.created_at DESC NULLS LAST, m.id DESC) n
      ${newestVisibleChat(Prisma.sql`n.contact_id`, accountId)}
      JOIN contacts ct ON ct.account_id=n.account_id AND ct.id=n.contact_id
    ORDER BY n.created_at DESC NULLS LAST, n.id DESC LIMIT ${RECORD_SEARCH_LIMIT})` : Prisma.empty;
  const notes = digits === 'deny' ? [] : await tx.$queryRaw<{ id: string; kind: 'chat' | 'contact'; conversation_id: string; name: string | null; phone: string | null;
    text: string; created_at: Date | null }[]>`
    SELECT * FROM ((SELECT n.id::text AS id, 'chat' AS kind, c.id::text AS conversation_id, ct.name, ct.phone, n.body AS text, n.created_at
    FROM conversation_notes n JOIN conversations c ON c.account_id=n.account_id AND c.id=n.conversation_id
      JOIN contacts ct ON ct.account_id=c.account_id AND ct.id=c.contact_id
    WHERE n.account_id=${accountId}::uuid AND n.deleted_at IS NULL AND ${holds(Prisma.sql`n.body`)} AND ${Prisma.raw(conversationVisibleSql('c'))}
    ORDER BY n.created_at DESC, n.id DESC LIMIT ${RECORD_SEARCH_LIMIT})
    ${contactNotes}) hits
    ORDER BY created_at DESC NULLS LAST, id DESC LIMIT ${RECORD_SEARCH_LIMIT}`;

  let tickets: { id: string; number: number; subject: string; status: TicketStatus; conversation_id: string; name: string | null; phone: string | null }[] = [];
  let number: number | null = null;
  // Tickets are the tasks part of the app (/api/tickets): a custom role needs View there, not only in chats.
  if (customerTicketsEnabled() && areaRole(ctx, 'tasks')) {
    await limitTime();
    number = Number(/^#?(\d{1,9})$/.exec(query)?.[1] ?? NaN) || null;
    // A ticket whose chat was deleted opens nothing, so it is no hit.
    tickets = await tx.$queryRaw`
      SELECT tickets.id::text AS id, tickets.number, tickets.subject, tickets.status, tickets.conversation_id::text AS conversation_id, ct.name, ct.phone
      FROM tickets LEFT JOIN contacts ct ON ct.account_id=tickets.account_id AND ct.id=tickets.contact_id
      WHERE tickets.account_id=${accountId}::uuid AND tickets.conversation_id IS NOT NULL
        AND (tickets.number=${number}::int OR ${digits === 'deny' ? Prisma.sql`FALSE` : holds(Prisma.sql`tickets.subject`)})
        AND ${Prisma.raw(ticketVisibleSql(SESSION_USER_SQL, SESSION_ROLE_SQL))}
      ORDER BY (tickets.number=${number}::int) DESC NULLS LAST, (tickets.status IN ('open','pending')) DESC,
        tickets.created_at DESC, tickets.id DESC LIMIT ${RECORD_SEARCH_LIMIT}`;
  }

  return {
    people: people.map((row) => ({
      contact_id: row.id, conversation_id: row.conversation_id, channel: row.channel, contact_name: nameOf(row),
      phone: displayPhone(row.phone, mask) || null, email: mask ? null : row.email, username: mask ? null : row.username,
    })),
    notes: notes.filter((row) => holdsQuery(row.text)).map((row) => ({
      note_id: row.id, kind: row.kind, conversation_id: row.conversation_id, contact_name: nameOf(row),
      snippet: containsSnippet(shown(row.text), query), created_at: row.created_at?.toISOString() ?? null,
    })),
    tickets: tickets.filter((row) => row.number === number || holdsQuery(row.subject)).map((row) => ({
      ticket_id: row.id, number: row.number, subject: shown(row.subject), status: row.status, conversation_id: row.conversation_id, contact_name: nameOf(row),
    })),
  };
}
