// Backlog 276, job clevertap.push: what waits for a workspace's CleverTap project, at most one job per workspace at a time (its lane).
//
// Rows are claimed and committed before each call. Deletions go first, then changed contacts, then events, then "Send all contacts". A profile
// is built from the contact as it is now and may be sent twice without harm; an event may not (CleverTap documents no protection against a
// second copy), so one whose answer was lost is kept as 'unclear' and never sent again by itself. CleverTap allows a number of requests at the
// same time, not per minute: one workspace makes one at a time, and waits longer after each refusal or missing answer.
// The identity is our contact id, so nothing about the person is needed to have the profile deleted after the contact is gone.
// Logs carry codes and counts only.
import { getWorkerPrisma } from '@/lib/db/prisma';
import { isFormEmail } from '@/lib/web-forms/answers';
import { clevertapDelete, clevertapUpload, type ClevertapAuth, type ClevertapFailure, type ClevertapResult } from './api';
import { CLEVERTAP_PUSH_JOB, clevertapEnabled, DELETE_MAX, UPLOAD_MAX, type ClevertapField } from './config';
import { clevertapTx, storedClevertapAuth } from './connection';

/** Calls in one job; what is left waits for the next minute. */
const MAX_CALLS = 20;
/** A claim older than this belongs to a worker that is gone (a call lasts 10 s). */
const STALE_MINUTES = 15;
const MINUTE = 60_000;
/** CleverTap's limit for a value. */
const MAX_VALUE = 1_024;

const EVENT_NAMES: Record<string, string> = {
  'message.received': 'Bodhinox Message Received', 'message.sent': 'Bodhinox Message Sent', 'message.delivered': 'Bodhinox Message Delivered',
  'message.read': 'Bodhinox Message Read', 'message.failed': 'Bodhinox Message Failed', 'order.created': 'Bodhinox Order Placed',
  'order.paid': 'Bodhinox Order Paid', 'order.shipped': 'Bodhinox Order Shipped', 'order.delivered': 'Bodhinox Order Delivered',
  'order.returned': 'Bodhinox Order Returned', 'form.submitted': 'Bodhinox Form Submitted',
};
/** The ids, states and amounts an event may carry; anything else in the event feed stays here. */
const EVENT_KEYS: Record<string, string> = { order_id: 'Order ID', status: 'Status', source: 'Source', currency: 'Currency', form_id: 'Form ID' };
const AMOUNT_KEYS = ['total_minor', 'amount_minor'];

export interface ContactRow {
  id: string; name: string | null; phone: string; email: string | null; city: string | null; opted_in_at: Date | null; opted_out_at: Date | null; tags: string[] | null;
}

/** One profile record: the chosen fields only. An opt-out always goes along; an opt-in never switches messages on in CleverTap. */
export function profileRecord(c: ContactRow, fields: readonly ClevertapField[]): Record<string, unknown> {
  const has = (f: ClevertapField) => fields.includes(f);
  const data: Record<string, unknown> = { 'Bodhinox Contact': 'yes' };
  if (has('name') && c.name?.trim()) data.Name = c.name.trim().slice(0, MAX_VALUE);
  if (has('phone') && /^[1-9]\d{7,14}$/.test(c.phone)) data.Phone = `+${c.phone}`;
  if (has('email') && isFormEmail(c.email)) data.Email = c.email.trim();
  if (has('city') && c.city?.trim()) data['Bodhinox City'] = c.city.trim().slice(0, MAX_VALUE);
  if (has('tags')) data['Bodhinox Tags'] = c.tags?.length ? c.tags.join(', ').slice(0, MAX_VALUE) : 'none';
  if (has('opt_in')) data['Bodhinox Opt In'] = c.opted_out_at ? 'opted_out' : c.opted_in_at ? 'opted_in' : 'none';
  if (c.opted_out_at) data['MSG-whatsapp'] = false;
  return { identity: c.id, type: 'profile', profileData: data };
}

interface EventRow { event: string; data: Record<string, unknown>; occurred_at: Date; contact_id: string; channel: string | null }
export function eventRecord(row: EventRow): Record<string, unknown> {
  const data: Record<string, string | number> = {};
  if (row.channel) data.Channel = row.channel;
  for (const [key, name] of Object.entries(EVENT_KEYS)) {
    const value = row.data[key];
    if (typeof value === 'string' && value) data[name] = value.slice(0, 200);
  }
  const amount = AMOUNT_KEYS.map((k) => row.data[k]).find((v) => typeof v === 'number');
  if (typeof amount === 'number') data.Amount = amount / 100;
  return { identity: row.contact_id, type: 'event', evtName: EVENT_NAMES[row.event] ?? row.event, ts: Math.floor(row.occurred_at.getTime() / 1_000), evtData: data };
}

interface Connection {
  id: string; auth: ClevertapAuth | null; fields: ClevertapField[]; backfill_running: boolean; backfill_after: string | null;
}
async function loadConnection(accountId: string): Promise<Connection | null> {
  const [row] = await clevertapTx(accountId, (tx) => tx.$queryRaw<(Omit<Connection, 'auth'> & { region: string; project_id: string; passcode_enc: string })[]>`
    SELECT id::text AS id, region, project_id, passcode_enc, fields, backfill_running, backfill_after::text AS backfill_after
    FROM clevertap_connections WHERE account_id=${accountId}::uuid AND status='active' AND next_push_at <= now()`);
  return row ? { id: row.id, auth: storedClevertapAuth(row), fields: row.fields, backfill_running: row.backfill_running, backfill_after: row.backfill_after } : null;
}

/** The next waiting rows of a kind, marked before anything is sent. */
const claim = (accountId: string, kind: 'profile' | 'event') => clevertapTx(accountId, (tx) => tx.$queryRaw<{ id: bigint; contact_id: string }[]>`
  UPDATE clevertap_outbox SET state='sending', claimed_at=now() WHERE id IN (
    SELECT id FROM clevertap_outbox WHERE account_id=${accountId}::uuid AND state='queued' AND kind=${kind} ORDER BY id LIMIT ${UPLOAD_MAX}::int FOR UPDATE SKIP LOCKED)
  RETURNING id, contact_id::text AS contact_id`);
const settle = (accountId: string, ids: bigint[], state: 'queued' | 'unclear' | null) => clevertapTx(accountId, (tx) => state
  ? tx.$executeRaw`UPDATE clevertap_outbox SET state=${state}, claimed_at=NULL WHERE account_id=${accountId}::uuid AND id=ANY(${ids}::bigint[])`
  : tx.$executeRaw`DELETE FROM clevertap_outbox WHERE account_id=${accountId}::uuid AND id=ANY(${ids}::bigint[])`);

const readContacts = (accountId: string, where: { ids: string[] } | { after: string | null }) => clevertapTx(accountId, (tx) => tx.$queryRaw<ContactRow[]>`
  SELECT c.id::text AS id, c.name, c.phone_normalized AS phone, c.email, c.city, c.opted_in_at, c.opted_out_at,
    (SELECT array_agg(t.name ORDER BY t.name) FROM contact_tags ct JOIN tags t ON t.account_id=ct.account_id AND t.id=ct.tag_id
      WHERE ct.account_id=c.account_id AND ct.contact_id=c.id) AS tags
  FROM contacts c WHERE c.account_id=${accountId}::uuid
    AND (${'ids' in where}::boolean IS FALSE OR c.id=ANY(${'ids' in where ? where.ids : []}::uuid[]))
    AND (${'after' in where ? where.after : null}::uuid IS NULL OR c.id > ${'after' in where ? where.after : null}::uuid)
  ORDER BY c.id LIMIT ${UPLOAD_MAX}::int`);

/** The result of a call on the connection: a pause that grows from 1 minute to about an hour, a refused passcode, or all well. */
async function note(accountId: string, connectionId: string, result: ClevertapResult): Promise<void> {
  const code: Record<ClevertapFailure, string> = { busy: 'busy', unclear: 'unreachable', key_invalid: 'key_invalid', refused: 'refused' };
  await clevertapTx(accountId, (tx) => result.ok
    ? tx.$executeRaw`UPDATE clevertap_connections SET last_pushed_at=now(), failure_count=0, refused_count=refused_count+${result.refused}::int,
        last_error_code=${result.refused ? 'refused' : null} WHERE account_id=${accountId}::uuid AND id=${connectionId}::uuid`
    : tx.$executeRaw`UPDATE clevertap_connections SET failure_count=failure_count+1, last_error_code=${code[result.status]},
        status=CASE WHEN ${result.status === 'key_invalid'} THEN 'key_invalid' ELSE status END,
        next_push_at=now() + make_interval(mins => LEAST(60, power(2, LEAST(failure_count, 6)))::int)
      WHERE account_id=${accountId}::uuid AND id=${connectionId}::uuid`);
}

/** Sends one batch of what is next: true while there may be more. */
async function pass(accountId: string, connection: Connection, auth: ClevertapAuth): Promise<boolean> {
  const done = async (result: ClevertapResult) => { await note(accountId, connection.id, result); return result.ok; };

  const gone = (await clevertapTx(accountId, (tx) => tx.$queryRaw<{ id: string }[]>`SELECT contact_id::text AS id FROM clevertap_deletions
    WHERE account_id=${accountId}::uuid AND refused_at IS NULL ORDER BY created_at, contact_id LIMIT ${DELETE_MAX}::int`)).map((r) => r.id);
  if (gone.length) {
    const result = await clevertapDelete(auth, gone);
    // Only an accepted request ends it. A refused one (a passcode may be allowed to upload and not to delete) is set aside and shown, so it
    // never holds up the rest; connecting again asks once more. After no answer or a busy one the same ids go again.
    if (!result.ok && (result.status === 'refused' || result.status === 'key_invalid')) {
      await clevertapTx(accountId, (tx) => tx.$executeRaw`UPDATE clevertap_deletions SET refused_at=now() WHERE account_id=${accountId}::uuid AND contact_id=ANY(${gone}::uuid[])`);
      return true;
    }
    if (result.ok) await clevertapTx(accountId, (tx) => tx.$executeRaw`DELETE FROM clevertap_deletions WHERE account_id=${accountId}::uuid AND contact_id=ANY(${gone}::uuid[])`);
    return done(result);
  }

  const changed = await claim(accountId, 'profile');
  if (changed.length) {
    const ids = changed.map((r) => r.id);
    const contacts = await readContacts(accountId, { ids: [...new Set(changed.map((r) => r.contact_id))] });
    if (!contacts.length) { await settle(accountId, ids, null); return true; }
    const result = await clevertapUpload(auth, contacts.map((c) => profileRecord(c, connection.fields)));
    await settle(accountId, ids, result.ok || result.status === 'refused' ? null : 'queued');
    // Refused as a whole: the same records would be refused again, so they are counted and given up; the pause still applies.
    return done(result);
  }

  const events = await claim(accountId, 'event');
  if (events.length) {
    const ids = events.map((r) => r.id);
    const rows = await clevertapTx(accountId, (tx) => tx.$queryRaw<EventRow[]>`SELECT o.event, o.data, o.occurred_at, c.id::text AS contact_id, v.channel
      FROM clevertap_outbox o LEFT JOIN conversations v ON v.account_id=o.account_id AND v.id=o.conversation_id
      JOIN contacts c ON c.account_id=o.account_id AND c.id=COALESCE(o.contact_id, v.contact_id)
      WHERE o.account_id=${accountId}::uuid AND o.id=ANY(${ids}::bigint[]) ORDER BY o.id`);
    if (!rows.length) { await settle(accountId, ids, null); return true; }
    const result = await clevertapUpload(auth, rows.map(eventRecord));
    await settle(accountId, ids, result.ok || result.status === 'refused' ? null : result.status === 'unclear' ? 'unclear' : 'queued');
    return done(result);
  }

  if (!connection.backfill_running) return false;
  const contacts = await readContacts(accountId, { after: connection.backfill_after });
  const result = contacts.length ? await clevertapUpload(auth, contacts.map((c) => profileRecord(c, connection.fields))) : { ok: true as const, refused: 0 };
  // A batch refused as a whole is stepped over, so one never holds up the rest.
  if (result.ok || result.status === 'refused') await clevertapTx(accountId, (tx) => contacts.length === UPLOAD_MAX
    ? tx.$executeRaw`UPDATE clevertap_connections SET backfill_after=${contacts[contacts.length - 1].id}::uuid
        WHERE account_id=${accountId}::uuid AND id=${connection.id}::uuid AND backfill_running`
    : tx.$executeRaw`UPDATE clevertap_connections SET backfill_running=false, backfill_after=NULL, backfilled_at=now()
        WHERE account_id=${accountId}::uuid AND id=${connection.id}::uuid AND backfill_running`);
  return contacts.length ? done(result) : false;
}

export async function handleClevertapPush(accountId: string): Promise<void> {
  if (!clevertapEnabled()) return;
  // Rows of a worker that stopped in the middle of a call: a profile may go again, an event may have been taken.
  await clevertapTx(accountId, (tx) => tx.$executeRaw`UPDATE clevertap_outbox SET state=CASE WHEN kind='event' THEN 'unclear' ELSE 'queued' END, claimed_at=NULL
    WHERE account_id=${accountId}::uuid AND state='sending' AND claimed_at < now() - make_interval(mins => ${STALE_MINUTES}::int)`);
  for (let call = 0; call < MAX_CALLS; call++) {
    // Read again before each call: an admin who disconnected or changed the choices is heard at once.
    const connection = await loadConnection(accountId);
    if (!connection) return;
    if (!connection.auth) return note(accountId, connection.id, { ok: false, status: 'key_invalid' });
    if (!(await pass(accountId, connection, connection.auth))) return;
  }
}

let lastSchedule = Number.NEGATIVE_INFINITY;
/** Once a minute: one job for each workspace with something to send. Returns how many. */
export async function scheduleClevertapPushes(now: number = Date.now(), force = false): Promise<number> {
  if (!clevertapEnabled() || (!force && now - lastSchedule < MINUTE)) return 0;
  lastSchedule = now;
  const prisma = getWorkerPrisma();
  const due = await prisma.$queryRaw<{ account_id: string }[]>`SELECT account_id::text AS account_id FROM clevertap_due()`;
  for (const { account_id } of due) {
    await prisma.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,lane_key,max_attempts)
      VALUES(${CLEVERTAP_PUSH_JOB},${account_id}::uuid,'{}'::jsonb,${`clevertap-push:${account_id}:${Math.floor(now / MINUTE)}`},${`clevertap:${account_id}`},1)
      ON CONFLICT(dedupe_key) DO NOTHING`;
  }
  return due.length;
}
