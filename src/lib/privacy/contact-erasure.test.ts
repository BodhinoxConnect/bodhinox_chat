import { beforeEach, describe, expect, it, vi } from 'vitest';

const A = '11111111-1111-4111-8111-111111111111';
const CONTACT = '33333333-3333-4333-8333-333333333333';
const USER = '22222222-2222-4222-8222-222222222222';
const JOB = '44444444-4444-4444-8444-444444444444';
const url = (bucket: string, key: string) => `/api/media/object?${new URLSearchParams({ bucket, key })}`;

const h = vi.hoisted(() => ({
  contact: [] as { phone: string | null; wa: string | null }[],
  media: [] as { media_url: string }[],
  library: [] as { object_key: string }[],
  numbers: [] as { phone_number_id: string }[],
  sql: [] as { sql: string; values: unknown[] }[],
  removed: [] as string[],
  configured: true,
  failExports: false,
  chatExports: [] as { id: string; status: string; extension: string }[],
  deleted: [] as string[],
  failDelete: false,
  contexts: [] as unknown[],
}));

const text = (s: TemplateStringsArray) => s.join('?');
const query = async (s: TemplateStringsArray, ...values: unknown[]) => {
  const q = text(s);
  h.sql.push({ sql: q, values });
  if (q.includes('UPDATE chat_exports')) {
    if (h.failExports) throw new Error('secret detail');
    return h.chatExports;
  }
  if (q.includes('FROM contact_consent_events')) return [{ n: 2 }];
  if (/FROM contacts\s+WHERE/.test(q)) return h.contact;
  if (q.includes('FROM messages m')) return h.media;
  if (q.includes('crm_erasure_phone_number_ids()')) return h.numbers;
  if (q.includes('in_library')) return h.library;
  if (q.includes('FROM conversations')) return [{ id: 'conv-1' }];
  return [];
};
const exec = async (s: TemplateStringsArray, ...values: unknown[]) => {
  h.sql.push({ sql: text(s), values });
  if (h.failExports && text(s).includes('report_runs')) throw new Error('secret detail');
  return 1;
};
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({ $queryRaw: query, $executeRaw: exec }) }));
vi.mock('@/lib/db/tenant', () => ({
  withTenant: async (ctx: unknown, fn: (tx: unknown) => unknown) => {
    h.contexts.push(ctx);
    return fn({ $queryRaw: query, $executeRaw: exec });
  },
}));
vi.mock('@/lib/storage/server', () => ({
  storageConfigured: () => h.configured,
  deletePrivateObjects: async (keys: string[]) => {
    if (h.failDelete) throw new Error('secret detail');
    h.deleted.push(...keys);
  },
  removeMedia: async (ctx: { accountId: string }, bucket: string, key: string, worker: boolean) => {
    expect(ctx.accountId).toBe(A);
    expect(worker).toBe(true);
    h.removed.push(`${bucket}:${key}`);
  },
}));

import { ContactErasureError, isErasableInboundMedia, parseMediaUrl, requestContactErasure, runContactErasure, wholeTokenPattern } from './contact-erasure';
import type { Prisma } from '@prisma/client';
type Sql = Prisma.Sql;

beforeEach(() => {
  Object.assign(h, { contact: [{ phone: '919000012345', wa: null }], media: [], library: [], numbers: [{ phone_number_id: 'PN1' }],
    sql: [], removed: [], configured: true, failExports: false, chatExports: [], deleted: [], failDelete: false, contexts: [] });
});

describe('[SEC-01] contact erasure', () => {
  it('parses private media URLs and only erases this workspace\'s mirrored inbound files', () => {
    const inbound = `account-${A}/inbound/1234-image.jpg`;
    expect(parseMediaUrl(url('chat-media', inbound))).toEqual({ bucket: 'chat-media', key: inbound });
    expect(parseMediaUrl('https://lookaside.fbsbx.com/x')).toBeNull();
    expect(isErasableInboundMedia(A, { bucket: 'chat-media', key: inbound })).toBe(true);
    expect(isErasableInboundMedia(A, { bucket: 'chat-media', key: `account-${A}/1700-brochure.pdf` })).toBe(false);
    expect(isErasableInboundMedia(A, { bucket: 'chat-media', key: `account-${USER}/inbound/x.jpg` })).toBe(false);
    expect(isErasableInboundMedia(A, { bucket: 'flow-media', key: inbound })).toBe(false);
  });

  it('audits and queues the request in one tenant transaction, refusing an unknown contact', async () => {
    const actor = { accountId: A, userId: USER, role: 'admin' as const };
    await requestContactErasure(actor, CONTACT);
    expect(h.contexts).toEqual([actor]);
    const writes = h.sql.filter((s) => s.sql.startsWith('INSERT'));
    expect(writes[0].sql).toContain('INSERT INTO jobs');
    expect(writes[0].values).toEqual(['contact.erase', A, JSON.stringify({ contactId: CONTACT, requestedBy: USER })]);
    expect(writes[1].sql).toContain("'contact.erasure_requested'");
    h.contact = [];
    await expect(requestContactErasure(actor, CONTACT)).rejects.toBeInstanceOf(ContactErasureError);
    await expect(requestContactErasure(actor, 'not-a-uuid')).rejects.toMatchObject({ code: 'invalid_request' });
  });

  it('is a no-op once the contact is gone', async () => {
    h.contact = [];
    expect(await runContactErasure(A, { contactId: CONTACT }, JOB)).toBeNull();
    expect(h.sql.some((s) => s.sql.includes('DELETE'))).toBe(false);
    // A retry after the erasure committed still removes the chat exports and expires the message log exports.
    expect(h.sql.filter((s) => s.sql.includes('UPDATE chat_exports'))).toHaveLength(1);
    expect(h.sql.filter((s) => s.sql.includes('UPDATE report_runs SET expires_at=now()'))).toHaveLength(1);
  });

  it('is not failed by message log exports that cannot be expired, and logs no detail', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    h.failExports = true;
    expect(await runContactErasure(A, { contactId: CONTACT }, JOB)).toMatchObject({ contacts: 1 });
    expect(errors.mock.calls).toEqual([['[contact-erasure] chat exports not removed', 'Error'], ['[contact-erasure] message log exports not expired', 'Error']]);
    errors.mockRestore();
  });

  it('deletes the prepared exports of its chats, and leaves a file storage would not delete to the sweep', async () => {
    h.chatExports = [{ id: USER, status: 'ready', extension: 'zip' }, { id: JOB, status: 'failed', extension: 'csv' }];
    await runContactErasure(A, { contactId: CONTACT }, JOB);
    expect(h.deleted).toEqual([`${A}/chat-exports/${USER}.zip`, `${A}/chat-exports/${JOB}.csv`]);
    const expired = () => h.sql.filter((s) => s.sql.includes("status='expired'")).map((s) => s.values);
    expect(expired()).toEqual([[A, USER]]);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    Object.assign(h, { sql: [], failDelete: true });
    expect(await runContactErasure(A, { contactId: CONTACT }, JOB)).toMatchObject({ contacts: 1 });
    expect(expired()).toEqual([]);
    expect(errors.mock.calls).toEqual([['[contact-erasure] chat export files left for the sweep']]);
    errors.mockRestore();
  });

  it('removes inbound media (not library items), scoped receipts and job payloads, then the rows and the contact', async () => {
    const keep = `account-${A}/inbound/1-kept.jpg`, gone = `account-${A}/inbound/2-photo.jpg`;
    h.media = [{ media_url: url('chat-media', gone) }, { media_url: url('chat-media', keep) }, { media_url: url('chat-media', `account-${A}/9-sent.pdf`) }];
    h.library = [{ object_key: keep }];
    const counts = await runContactErasure(A, { contactId: CONTACT, requestedBy: USER }, JOB);
    expect(h.removed).toEqual([`chat-media:${gone}`]);
    const receipts = h.sql.find((s) => s.sql.includes('DELETE FROM webhook_receipts'))!;
    expect(receipts.sql).toContain("status='processed'");
    expect(receipts.values).toContainEqual(['PN1']);
    expect(receipts.values).toContainEqual(['919000012345']);
    const jobs = h.sql.filter((s) => s.sql.includes('jobs'));
    expect(jobs.every((s) => s.values.includes(A))).toBe(true);
    expect(jobs[0].sql).toContain("status IN ('done','failed')");
    expect(jobs[0].values).toContain(JOB);
    expect(jobs[1].sql).toContain("type='webhook.delivery' AND status='pending'");
    const order = h.sql.map((s) => s.sql).filter((q) => /^(UPDATE|DELETE|INSERT)/.test(q.trim())).map((q) => q.trim().split(/\s+/).slice(0, 3).join(' '));
    expect(order.indexOf('DELETE FROM contacts')).toBeGreaterThan(order.indexOf('UPDATE broadcast_recipients SET'));
    expect(order.indexOf('DELETE FROM outbox_events')).toBeGreaterThan(order.indexOf('DELETE FROM contacts'));
    expect(order.indexOf('DELETE FROM tasks')).toBeLessThan(order.indexOf('DELETE FROM contacts'));
    expect(order).toContain('UPDATE tasks SET');
    expect(order.indexOf('DELETE FROM tickets')).toBeGreaterThan(-1);
    expect(order.indexOf('DELETE FROM tickets')).toBeLessThan(order.indexOf('DELETE FROM contacts'));
    expect(order.at(-1)).toBe('UPDATE report_runs SET');
    expect(order.at(-2)).toBe('UPDATE chat_exports e');
    expect(order.at(-3)).toBe('INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)');
    expect(counts).toMatchObject({ mediaFiles: 1, webhookReceipts: 1, consentEvents: 2, contacts: 1 });
    expect(h.contexts.every((c) => (c as { accountId: string }).accountId === A)).toBe(true);
  });

  it('deletes the AI calls before the contact, by link or by either form of the number, and audits a count only (ca1-a)', async () => {
    const counts = await runContactErasure(A, { contactId: CONTACT, requestedBy: USER }, JOB);
    const at = (needle: string) => h.sql.findIndex((s) => s.sql.includes(needle));
    expect(at('DELETE FROM voice_calls')).toBeGreaterThan(-1);
    expect(at('DELETE FROM voice_calls')).toBeLessThan(at('DELETE FROM contacts'));
    // ca3-c: the requests to phone the contact go after its calls are locked and before they are deleted; those of another contact stay.
    const asked = h.sql[at('DELETE FROM voice_call_requests')];
    expect(at('SELECT 1 FROM voice_calls c')).toBeLessThan(h.sql.indexOf(asked));
    expect(h.sql.indexOf(asked)).toBeLessThan(at('DELETE FROM voice_calls'));
    expect((asked.values[0] as Sql).values).toEqual([A, CONTACT]);
    // ca2-b: the contact, its calls, then the tasks, as an AI action and the delete of one call lock them.
    const locks = ['SELECT 1 FROM contacts', 'SELECT 1 FROM voice_calls', 'DELETE FROM tasks'].map(at);
    expect(locks).toEqual([...locks].sort((x, y) => x - y));
    expect(locks[0]).toBeGreaterThan(-1);
    const step = h.sql[at('DELETE FROM voice_calls')].values[0] as Sql;
    expect(step.values.slice(0, 2)).toEqual([A, CONTACT]);
    // Noted, without the number, so a late report of the phone company is not taken for a missed call.
    expect(at("'erased'")).toBeLessThan(at('DELETE FROM voice_calls'));
    expect(step.values[2]).toEqual(expect.arrayContaining(['919000012345', '9109000012345']));
    // ca2-e: events are found by the call too, so before it goes; one from the contact and one from the calls.
    expect(at("e.subject_kind = 'voice_call'")).toBeLessThan(at('DELETE FROM voice_calls'));
    expect(counts).toMatchObject({ voiceCalls: 1, domainEvents: 2 });
    const metadata = String(h.sql[at("'contact.erased'")].values.at(-1));
    expect(JSON.parse(metadata).voiceCalls).toBe(1);
    expect(metadata).not.toContain('9000012345');
  });

  it('matches no unlinked AI call by a number that is too short (ca1-a)', async () => {
    h.contact = [{ phone: '123', wa: null }];
    await runContactErasure(A, { contactId: CONTACT }, JOB);
    expect((h.sql.find((s) => s.sql.includes('DELETE FROM voice_calls'))!.values[0] as Sql).values).toEqual([A, CONTACT, [], []]);
  });

  it('finishes Plivo\'s waiting reports of a call from this number on this workspace\'s own lines, and audits a count only (ca1-d)', async () => {
    const counts = await runContactErasure(A, { contactId: CONTACT, requestedBy: USER }, JOB);
    const at = h.sql.findIndex((s) => s.sql.includes('UPDATE voice_webhook_receipts'));
    const { sql, values } = h.sql[at];
    expect(sql).toContain("SET outcome='erased', processed_at=now(), caller_number=NULL");
    expect(sql).toContain("r.outcome='waiting'");
    // Receipts name no workspace: without the join, another workspace's report of this caller would go too.
    expect(sql).toMatch(/EXISTS \(SELECT 1 FROM voice_lines l\s+WHERE l\.account_id=\?::uuid AND l\.phone_number=r\.line_number AND l\.created_at <= r\.initiated_at/);
    expect(sql).toContain('l.deleted_at IS NULL OR l.deleted_at >= r.initiated_at');
    expect(values[0]).toEqual(expect.arrayContaining(['919000012345', '9109000012345']));
    expect(values[1]).toBe(A);
    // The same transaction as the audit row, so a crash never leaves the contact gone and its number in a report.
    expect(at).toBeLessThan(h.sql.findIndex((s) => s.sql.includes("'contact.erased'")));
    expect(counts).toMatchObject({ voiceReports: 1 });
    expect(String(h.sql.find((s) => s.sql.includes("'contact.erased'"))!.values.at(-1))).not.toContain('9000012345');
  });

  it('finishes a report in the spellings by which its call is linked to the contact, never of another person, and none by a number that is too short (ca1-d)', async () => {
    const callers = async (phone: string | null) => {
      h.contact = [{ phone, wa: null }];
      h.sql = [];
      await runContactErasure(A, { contactId: CONTACT }, JOB);
      return h.sql.find((s) => s.sql.includes('UPDATE voice_webhook_receipts'))!.values[0] as string[];
    };
    expect(await callers('123')).toEqual([]);
    expect(await callers(null)).toEqual([]);
    // Seven digits: an added or removed zero is another number.
    expect(await callers('9012345')).toEqual(['9012345']);
    // Outside India a zero makes another number (caller-number.ts), and contactOf (ca1-b) links by the same rule.
    expect(await callers('49301234567')).toEqual(['49301234567']);
    expect(await callers('490301234567')).toEqual(['490301234567']);
    expect(await callers('00919000012345')).toEqual(['919000012345', '9109000012345']);
  });

  it('empties the send records of this contact only, before its rows go, without touching key or state', async () => {
    await runContactErasure(A, { contactId: CONTACT }, JOB);
    const at = h.sql.findIndex((s) => s.sql.includes('outbound_intents'));
    const { sql, values } = h.sql[at];
    expect(sql).toContain("UPDATE outbound_intents i SET result='{}'::jsonb\n");
    expect(sql).toContain('i.account_id=?::uuid');
    expect(sql).not.toMatch(/SET[^W]*(status|idempotency_key|updated_at)/);
    expect(values).toEqual(expect.arrayContaining([CONTACT, A, ['conv-1']]));
    expect(at).toBeLessThan(h.sql.findIndex((s) => s.sql.includes('DELETE FROM contacts')));
    expect(h.sql.some((s) => s.sql.includes('DELETE FROM outbound_intents'))).toBe(false);
  });

  it('matches a number only as a whole token, and cancels only pending deliveries naming the contact id', async () => {
    const re = new RegExp(wholeTokenPattern('919000012345'));
    expect(re.test('{"phone":"919000012345"}')).toBe(true);
    expect(re.test('919000012345')).toBe(true);
    expect(re.test('{"phone":"+919000012345"}')).toBe(true);
    // Never inside a longer number, id or timestamp.
    expect(re.test('{"phone":"9190000123456"}')).toBe(false);
    expect(re.test('{"id":"x919000012345"}')).toBe(false);
    expect(new RegExp(wholeTokenPattern('a.b+c')).test('aXb+c')).toBe(false);

    await runContactErasure(A, { contactId: CONTACT }, JOB);
    const jobs = h.sql.filter((s) => s.sql.includes('jobs'));
    const fragment = (q: { values: unknown[] }) => q.values.find((v): v is Sql => typeof v === 'object' && v !== null && 'strings' in v)!;
    // Finished payloads: the contact id or the number as a whole token.
    expect(fragment(jobs[0]).sql).toMatch(/strpos\(payload::text, \?\) > 0 OR payload::text ~ ANY/);
    expect(fragment(jobs[0]).values).toEqual([CONTACT, [wholeTokenPattern('919000012345')]]);
    // Pending deliveries: the contact id only.
    expect(fragment(jobs[1]).sql).toBe('strpos(payload::text, ?) > 0');
    expect(fragment(jobs[1]).values).toEqual([CONTACT]);
  });

  it('matches receipts only on numbers the workspace alone holds', async () => {
    h.numbers = [];
    await runContactErasure(A, { contactId: CONTACT }, JOB);
    expect(h.sql.some((s) => s.sql.includes('crm_erasure_phone_number_ids()'))).toBe(true);
    expect(h.sql.some((s) => s.sql.includes('whatsapp_config'))).toBe(false);
    expect(h.sql.some((s) => /\bwebhook_receipts/.test(s.sql))).toBe(false);
  });

  it('skips receipt matching for a short or missing number and deletes media rows when storage was never configured', async () => {
    h.contact = [{ phone: '123', wa: null }];
    h.configured = false;
    h.media = [{ media_url: url('chat-media', `account-${A}/inbound/3-a.jpg`) }];
    await runContactErasure(A, { contactId: CONTACT }, JOB);
    expect(h.removed).toEqual([]);
    expect(h.sql.some((s) => s.sql.includes('DELETE FROM media_objects'))).toBe(true);
    expect(h.sql.some((s) => /\bwebhook_receipts/.test(s.sql))).toBe(false);
    await expect(runContactErasure(A, { contactId: 'x' })).rejects.toThrow(/Invalid/);
  });
});
