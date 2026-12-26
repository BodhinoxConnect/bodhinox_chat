// v3.2-e: the bulk contact update on a real PostgreSQL with the constrained roles: what the two routes answer, one job per
// Idempotency-Key and at most five open, a resumed or doubled pass that never does a row twice, nothing but the allowed
// fields changed and nothing started, and a contact erasure that wins against a running job.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET } from '@/app/api/v1/contacts/bulk/[id]/route';
import { POST } from '@/app/api/v1/contacts/bulk/route';
import { generateApiKey } from '@/lib/api-keys/keys';
import { disconnectDatabases } from '@/lib/db/prisma';
import { runDataRetentionSweep } from '@/lib/jobs/data-retention';
import { handleJob } from '@/lib/jobs/handlers';
import type { Job } from '@/lib/jobs/queue';
import { runContactErasure } from '@/lib/privacy/contact-erasure';
import { RATE_LIMITS } from '@/lib/rate-limit';
import { apiKeyRequest, cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture } from '@/test/tenancy/fixtures';
import { handleContactsBulkJob } from './bulk-contacts';

const databases = fixtureDatabaseUrls();
const FIRST = { attempts: 1, maxAttempts: 5 }, LAST = { attempts: 5, maxAttempts: 5 };
const params = (id: string) => ({ params: Promise.resolve({ id }) });
const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
let serial = Number(String(Date.now()).slice(-7)) * 10;
const newPhone = () => `91980${String(serial++).slice(-8).padStart(8, '0')}`.slice(0, 13);

describe.skipIf(!databases)('[TEN-01] bulk contact update through the public API (v3.2-e)', { timeout: 120_000 }, () => {
  let a: TenantFixture, b: TenantFixture;

  /** A key of its own per use: a key may ask for ten bulk updates a minute. */
  const newKey = async (t: TenantFixture, scopes = ['contacts:write']) => {
    const key = generateApiKey();
    await q('INSERT INTO api_keys(account_id,created_by,name,key_prefix,key_hash,scopes) VALUES($1,$2,$3,$4,$5,$6)',
      [t.accountId, t.users.owner.userId, 'v3.2-e', key.prefix, key.hash, scopes]);
    return key.plaintext;
  };
  const contact = async (t: TenantFixture, name = 'Before', phone = newPhone()) => ({ phone,
    id: (await q<{ id: string }>('INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,$4) RETURNING id::text AS id', [t.accountId, t.users.owner.userId, phone, name]))[0].id });
  const send = (key: string, contacts: unknown, headers: Record<string, string> = {}) => POST(apiKeyRequest(key, 'POST', '/api/v1/contacts/bulk', { contacts }, headers));
  const accept = async (key: string, contacts: unknown) => {
    const response = await send(key, contacts);
    expect(response.status).toBe(202);
    return (await response.json()).data.job_id as string;
  };
  const status = async (key: string, id: string) => (await GET(apiKeyRequest(key, 'GET', `/api/v1/contacts/bulk/${id}`), params(id))).json().then((body) => body.data);
  const row = async (id: string) => (await q<{ status: string; items: unknown; next_index: number }>('SELECT * FROM api_contact_jobs WHERE id=$1', [id]))[0];
  const passes = (id: string) => q<Job>("SELECT * FROM jobs WHERE type='api.contacts_bulk' AND payload->>'jobId'=$1 ORDER BY created_at, dedupe_key", [id]);
  const run = (id: string, attempt = FIRST, lease?: () => void) => handleContactsBulkJob(a.accountId, { jobId: id }, attempt, lease);
  /** Lets a pass do `rows` rows and then stops it, as a lost lease does. */
  const stopAfter = (rows: number) => { let left = rows; return () => { if (left-- === 0) throw new Error('lease lost'); }; };

  /** Until `n` statements of a pass or an erasure wait for a lock. */
  const waiting = (n: number) => vi.waitFor(async () => {
    expect(await q("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query ~ 'FROM contacts|UPDATE api_contact_jobs j'")).toHaveLength(n);
  }, { timeout: 10_000, interval: 50 });
  /** Holds the contact's row while `work` starts a pass, then lets go and waits for the pass. */
  const whileLocked = async <T>(contactId: string, work: () => Promise<{ pass: Promise<T> }>): Promise<T> => {
    const client = await fixtureOwnerPool().connect();
    let started: { pass: Promise<T> };
    try {
      await client.query('BEGIN');
      await client.query('SELECT 1 FROM contacts WHERE id=$1 FOR UPDATE', [contactId]);
      started = await work();
    } finally {
      await client.query('COMMIT');
      client.release();
    }
    return started.pass;
  };

  beforeAll(async () => { ({ a, b } = await createTenantPair({ label: 'bulk' })); }, 60_000);
  beforeEach(() => { vi.stubEnv('API_V1_EXTRAS_ENABLED', 'true'); });
  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await q('DELETE FROM api_contact_jobs WHERE account_id = ANY($1::uuid[])', [[a.accountId, b.accountId]]);
  });
  afterAll(async () => {
    if (a) {
      await q('DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])', [[a.accountId, b.accountId]]);
      await cleanupTenants([a.accountId, b.accountId]);
    }
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('answers 404 while switched off, 401 without a key, 403 without the scope, and 404 for another workspace\'s job', async () => {
    const key = await newKey(a), reader = await newKey(a, ['contacts:read']);
    const id = await accept(key, [{ id: a.contactId, name: 'x' }]);
    const both = async (k: string, job = id) => [(await send(k, [{ id: a.contactId, name: 'x' }])).status,
      (await GET(apiKeyRequest(k, 'GET', `/api/v1/contacts/bulk/${job}`), params(job))).status];
    expect(await both(generateApiKey().plaintext)).toEqual([401, 401]);
    expect(await both(reader)).toEqual([403, 403]);
    for (const job of [id, randomUUID(), 'x']) expect((await GET(apiKeyRequest(await newKey(b), 'GET', '/api/v1/contacts/bulk/x'), params(job))).status).toBe(404);
    vi.stubEnv('API_V1_EXTRAS_ENABLED', 'false');
    expect(await both(key)).toEqual([404, 404]);
    // Accepted before the switch went off: it still finishes.
    await run(id);
    expect((await row(id)).status).toBe('done');
  });

  it('refuses consent fields, repeated contacts, bad keys and big bodies with nothing stored, and the eleventh call in a minute', async () => {
    const key = await newKey(a), c = await contact(a);
    const refused: [unknown, number][] = [
      [[{ id: c.id, opted_out: false }], 400], [[{ id: c.id, name: 'x' }, { phone: `+${c.phone}`, opted_in: true }], 400],
      [[{ id: c.id, name: 'x' }, { phone: `+${c.phone}`, name: 'y' }], 400], [[], 400], ['x', 400],
      [Array.from({ length: 500 }, () => ({ id: randomUUID(), custom_fields: Object.fromEntries(Array.from({ length: 5 }, (_, n) => [`f${n}`, 'x'.repeat(1000)])) })), 413],
    ];
    for (const [contacts, code] of refused) expect((await send(key, contacts)).status).toBe(code);
    expect((await send(key, [{ id: c.id, name: 'x' }], { 'idempotency-key': 'a b' })).status).toBe(400);
    expect(await q('SELECT 1 FROM api_contact_jobs WHERE account_id=$1', [a.accountId])).toEqual([]);
    for (let n = refused.length + 1; n < 10; n++) expect((await send(key, [])).status).toBe(400);
    const limited = await send(key, [{ id: c.id, name: 'x' }]);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
  });

  it('changes contacts by id and phone, counts the rest as errors, keeps consent, and starts nothing', async () => {
    const key = await newKey(a), u = a.users.owner.userId, one = await contact(a), two = await contact(a), same = await contact(a, 'Same');
    const foreign = await contact(b), tag = (name: string) => `bulk-${name}-${one.phone}`;
    await q(`UPDATE contacts SET opted_out_at=now(), opt_out_source='keyword', blocked_at=now(), instagram_opted_out_at=now(), sms_opted_in_at=now() WHERE id=$1`, [one.id]);
    const field = async (name: string, type = 'text') => (await q<{ id: string }>('INSERT INTO custom_fields(account_id,user_id,field_name,field_type) VALUES($1,$2,$3,$4) RETURNING id::text AS id', [a.accountId, u, name, type]))[0].id;
    const city = await field('Bulk city'), age = await field('Bulk age', 'number');
    await field('Bulk twin'); await field('bulk TWIN');
    await q("INSERT INTO contact_custom_values(account_id,contact_id,custom_field_id,value) VALUES($1,$2,$3,'Pune')", [a.accountId, two.id, city]);
    const [old] = await q<{ id: string }>('INSERT INTO tags(account_id,user_id,name) VALUES($1,$2,$3) RETURNING id::text AS id', [a.accountId, u, tag('Old')]);
    await q('INSERT INTO contact_tags(account_id,contact_id,tag_id) VALUES($1,$2,$3)', [a.accountId, two.id, old.id]);
    // What a single change would start: rules on the tag and the field, a webhook, and a sequence that ends at a tag.
    await q(`INSERT INTO automations(account_id,user_id,name,trigger_type,trigger_config,is_active) VALUES($1,$2,'t','tag_removed',$3::jsonb,true),($1,$2,'f','field_changed','{"field":"name"}',true)`,
      [a.accountId, u, JSON.stringify({ tag_id: old.id })]);
    await q("INSERT INTO webhook_endpoints(account_id,created_by,url,secret,events) VALUES($1,$2,'https://hooks.example.com/bulk','x',ARRAY['contact.updated','contact.tag_added','contact.tag_removed'])", [a.accountId, u]);
    const kept = (id: string) => q("SELECT to_jsonb(c) - 'name' - 'email' - 'company' - 'updated_at' AS row FROM contacts c WHERE id=$1", [id]);
    const before = [await kept(one.id), await kept(two.id)], foreignBefore = await q('SELECT * FROM contacts WHERE id=$1', [foreign.id]);

    const id = await accept(key, [
      { id: one.id, name: 'One', email: 'one@example.invalid', add_tags: [tag('New')], custom_fields: { 'BULK city': 'Mumbai', [age]: '+042' } },
      { phone: `+${two.phone}`, company: 'Two Ltd', add_tags: [tag('new')], remove_tags: [tag('OLD'), 'nobody has this'], custom_fields: { 'Bulk city': null } },
      { id: same.id, name: 'Same' },
      { id: foreign.id, name: 'Taken over' }, { phone: `+${foreign.phone}`, name: 'Taken over' }, { id: randomUUID(), name: 'x' },
      { id: a.contactId, name: 'Not written', custom_fields: { 'No such field': 'x' } },
      { phone: `+${newPhone()}`, name: 'Never made' },
    ]);
    const twin = await contact(a), wrong = await contact(a);
    const second = await accept(key, [{ id: twin.id, name: 'x', custom_fields: { 'Bulk twin': 'x' } }, { id: wrong.id, name: 'x', custom_fields: { 'Bulk age': 'old' } }]);
    expect(await status(key, id)).toMatchObject({ job_id: id, status: 'queued', total: 8, processed: 0, errors: [], finished_at: null });
    const others = () => q<{ n: number }>("SELECT count(*)::int AS n FROM jobs WHERE tenant_id=$1 AND type<>'api.contacts_bulk'", [a.accountId]);
    const started = await others();

    // The queued job itself, through the worker's dispatcher.
    const [pass] = await passes(id);
    expect(pass.payload).toEqual({ jobId: id });
    await handleJob(pass);
    await run(second);

    expect(await status(key, id)).toEqual({ job_id: id, status: 'done', total: 8, processed: 8, updated: 2, unchanged: 1, created_at: expect.any(String), finished_at: expect.any(String),
      errors: [...[3, 4, 5].map((index) => ({ index, code: 'not_found' })), { index: 6, code: 'unknown_custom_field' }, { index: 7, code: 'not_found' }] });
    expect((await status(key, second)).errors).toEqual([{ index: 0, code: 'ambiguous_custom_field' }, { index: 1, code: 'invalid_custom_field_value' }]);
    expect((await row(id)).items).toBeNull();
    const people = [one, two, twin, wrong].map((c) => c.id);
    expect(await q('SELECT name, email, company FROM contacts WHERE id = ANY($1::uuid[]) ORDER BY array_position($1::uuid[], id)', [people])).toEqual([
      { name: 'One', email: 'one@example.invalid', company: null }, { name: 'Before', email: null, company: 'Two Ltd' },
      { name: 'Before', email: null, company: null }, { name: 'Before', email: null, company: null }]);
    expect([await kept(one.id), await kept(two.id)]).toEqual(before);
    expect(await q('SELECT * FROM contacts WHERE id=$1', [foreign.id])).toEqual(foreignBefore);
    const values = await q<{ field: string; value: string }>('SELECT custom_field_id::text AS field, value FROM contact_custom_values WHERE contact_id = ANY($1::uuid[])', [[one.id, two.id]]);
    expect(values.sort((x, y) => x.value.localeCompare(y.value))).toEqual([{ field: age, value: '42' }, { field: city, value: 'Mumbai' }]);
    const tags = await q<{ contact: string; name: string }>('SELECT ct.contact_id::text AS contact, t.name FROM contact_tags ct JOIN tags t ON t.id=ct.tag_id WHERE ct.contact_id = ANY($1::uuid[])', [[one.id, two.id]]);
    // One new tag for both rows.
    expect(tags.map((t) => `${t.contact} ${t.name}`).sort()).toEqual([`${one.id} ${tag('New')}`, `${two.id} ${tag('New')}`].sort());
    expect(await q('SELECT 1 FROM tags WHERE account_id=$1 AND lower(name)=lower($2)', [a.accountId, tag('new')])).toHaveLength(1);
    expect(await others()).toEqual(started);
    expect(await q("SELECT 1 FROM contacts WHERE account_id=$1 AND name='Never made'", [a.accountId])).toEqual([]);
  });

  it("uses only its own workspace's tags: another one's tag of the same name is neither added nor removed", async () => {
    const key = await newKey(a), mine = await contact(a), theirs = await contact(b), name = `theirs-${theirs.phone}`;
    const [tag] = await q<{ id: string }>('INSERT INTO tags(account_id,user_id,name) VALUES($1,$2,$3) RETURNING id::text AS id', [b.accountId, b.users.owner.userId, name]);
    await q('INSERT INTO contact_tags(account_id,contact_id,tag_id) VALUES($1,$2,$3)', [b.accountId, theirs.id, tag.id]);
    const untouched = async () => [await q('SELECT * FROM tags WHERE account_id=$1 ORDER BY id', [b.accountId]),
      await q('SELECT contact_id::text AS contact, tag_id::text AS tag FROM contact_tags WHERE account_id=$1 ORDER BY 1, 2', [b.accountId])];
    const before = await untouched();
    const carried = () => q<{ account: string; id: string }>('SELECT t.account_id::text AS account, t.id::text AS id FROM contact_tags ct JOIN tags t ON t.id=ct.tag_id WHERE ct.contact_id=$1', [mine.id]);
    await run(await accept(key, [{ id: mine.id, add_tags: [name] }]));
    const added = await carried();
    expect(added).toEqual([{ account: a.accountId, id: expect.any(String) }]);
    expect(added[0].id).not.toBe(tag.id);
    await run(await accept(key, [{ id: mine.id, remove_tags: [name] }]));
    expect(await carried()).toEqual([]);
    expect(await untouched()).toEqual(before);
  });

  it('answers 429 to the status route over the limit of the key', async () => {
    const key = await newKey(a), id = randomUUID();
    const read = () => GET(apiKeyRequest(key, 'GET', `/api/v1/contacts/bulk/${id}`), params(id));
    for (let n = 0; n < RATE_LIMITS.publicApi.limit; n++) expect((await read()).status).toBe(404);
    const limited = await read();
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
  });

  it.each(['İstanbul', 'ΠΕΛΑΤΗΣ'])('makes one tag %s for all rows, finds it again and removes it, though JavaScript and PostgreSQL lower its letters differently', async (word) => {
    const key = await newKey(a), one = await contact(a), two = await contact(a), name = `${word} ${one.phone}`;
    const carried = () => q<{ contact: string; name: string }>(`SELECT ct.contact_id::text AS contact, t.name FROM contact_tags ct JOIN tags t ON t.id=ct.tag_id
      WHERE ct.contact_id = ANY($1::uuid[]) ORDER BY array_position($1::uuid[], ct.contact_id)`, [[one.id, two.id]]);
    const first = await accept(key, [{ id: one.id, add_tags: [name] }, { id: two.id, add_tags: [name] }]);
    await run(first);
    expect(await status(key, first)).toMatchObject({ status: 'done', updated: 2 });
    expect(await carried()).toEqual([{ contact: one.id, name }, { contact: two.id, name }]);
    const again = await accept(key, [{ id: one.id, add_tags: [name] }, { id: two.id, remove_tags: [name] }]);
    await run(again);
    expect(await status(key, again)).toMatchObject({ status: 'done', updated: 1, unchanged: 1 });
    expect(await carried()).toEqual([{ contact: one.id, name }]);
    expect(await q('SELECT 1 FROM tags WHERE account_id=$1 AND name LIKE $2', [a.accountId, `%${one.phone}`])).toHaveLength(1);
  });

  it('locks the contacts a number can mean in id order, as a merge does', async () => {
    const key = await newKey(a), local = newPhone().slice(-9), [low, high] = [randomUUID(), randomUUID()].sort();
    // The higher id comes first in the table and in the index.
    for (const [id, phone] of [[high, `440${local}`], [low, `44${local}`]])
      await q("INSERT INTO contacts(id,account_id,user_id,phone,name) VALUES($1,$2,$3,$4,'Before')", [id, a.accountId, a.users.owner.userId, phone]);
    const job = await accept(key, [{ phone: `+44${local}`, name: 'After' }]);
    await whileLocked(low, async () => {
      const pass = run(job);
      await waiting(1);
      expect(await q('SELECT id::text AS id FROM contacts WHERE id=$1 FOR UPDATE NOWAIT', [high])).toEqual([{ id: high }]);
      return { pass };
    });
    expect(await q('SELECT name FROM contacts WHERE id = ANY($1::uuid[]) ORDER BY id', [[low, high]])).toEqual([{ name: 'After' }, { name: 'Before' }]);
  });

  it('ends a sequence set to stop at the tag', async () => {
    const key = await newKey(a), c = await contact(a), name = `stop-${c.phone}`;
    const [tag] = await q<{ id: string }>('INSERT INTO tags(account_id,user_id,name) VALUES($1,$2,$3) RETURNING id', [a.accountId, a.users.owner.userId, name]);
    const [sequence] = await q<{ id: string }>("INSERT INTO sequences(account_id,channel,name,status,exit_on_tag_id) VALUES($1,'whatsapp',$2,'active',$3) RETURNING id", [a.accountId, name, tag.id]);
    await q('INSERT INTO sequence_subscriptions(account_id,sequence_id,contact_id) VALUES($1,$2,$3)', [a.accountId, sequence.id, c.id]);
    await run(await accept(key, [{ id: c.id, add_tags: [name] }]));
    expect(await q('SELECT status, exit_reason FROM sequence_subscriptions WHERE sequence_id=$1', [sequence.id])).toEqual([{ status: 'completed', exit_reason: 'tagged' }]);
  });

  it('goes on where it stopped, in passes of 50, and two passes at once never do a row twice', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const key = await newKey(a), people = await Promise.all(Array.from({ length: 120 }, () => contact(a)));
    const id = await accept(key, people.map((p) => ({ id: p.id, name: `After ${p.phone}` })));
    await expect(run(id, FIRST, stopAfter(30))).rejects.toThrow('Bulk contact update pass failed');
    expect(await status(key, id)).toMatchObject({ status: 'running', processed: 30, updated: 30, unchanged: 0 });
    // The retry of the stopped pass and a second one side by side. A row done twice would count as unchanged.
    await Promise.all([run(id), run(id)]);
    expect(await status(key, id)).toMatchObject({ status: 'done', processed: 120, updated: 120, unchanged: 0, errors: [] });
    expect(await q('SELECT 1 FROM contacts WHERE id = ANY($1::uuid[]) AND name <> $2 || phone', [people.map((p) => p.id), 'After '])).toEqual([]);

    const again = await accept(key, people.map((p) => ({ id: p.id, name: 'Again' })));
    for (let done = 50; done <= 100; done += 50) {
      await run(again);
      expect(await status(key, again)).toMatchObject({ status: 'running', processed: done });
      expect((await passes(again)).map((job) => (job as Job & { dedupe_key: string }).dedupe_key)).toContain(`api-contacts-bulk:${again}:${done}`);
    }
    await run(again);
    expect(await status(key, again)).toMatchObject({ status: 'done', updated: 120 });
    // A pass of a finished job does nothing and queues nothing.
    await run(again);
    expect(await passes(again)).toHaveLength(3);
  });

  it('gives one job for the same Idempotency-Key, also for calls at the same time, and 409 for other rows', async () => {
    const key = await newKey(a), c = await contact(a), rows = [{ id: c.id, name: 'Once' }], idem = { 'idempotency-key': `bulk-${randomUUID()}` };
    const answers = await Promise.all(Array.from({ length: 5 }, () => send(key, rows, idem)));
    expect(answers.map((r) => r.status)).toEqual([202, 202, 202, 202, 202]);
    const ids = new Set(await Promise.all(answers.map(async (r) => (await r.json()).data.job_id as string)));
    expect(ids.size).toBe(1);
    const [id] = ids;
    expect(await passes(id)).toHaveLength(1);
    const other = await send(key, [{ id: c.id, name: 'Twice' }], idem);
    expect(other.status).toBe(409);
    expect((await other.json()).error.code).toBe('idempotency_mismatch');
    // Another key's same value is another request; a repeat after the end answers the finished job.
    expect((await (await send(await newKey(a), rows, idem)).json()).data.job_id).not.toBe(id);
    await run(id);
    expect((await (await send(key, rows, idem)).json()).data).toEqual({ job_id: id, status: 'done', total: 1 });
    expect(await passes(id)).toHaveLength(1);
  });

  it('keeps at most five jobs open per workspace, also for calls at the same time', async () => {
    const [k1, k2, other] = [await newKey(a), await newKey(a), await newKey(b)];
    const answers = await Promise.all(Array.from({ length: 12 }, (_, n) => send(n % 2 ? k1 : k2, [{ id: a.contactId, name: `n${n}` }])));
    const codes = answers.map((r) => r.status);
    expect(codes.filter((code) => code === 202)).toHaveLength(5);
    const full = answers[codes.indexOf(429)];
    expect(codes.filter((code) => code === 429)).toHaveLength(7);
    expect((await full.json()).error.code).toBe('too_many_jobs');
    expect(await q('SELECT count(*)::int AS n FROM api_contact_jobs WHERE account_id=$1', [a.accountId])).toEqual([{ n: 5 }]);
    expect((await send(other, [{ id: b.contactId, name: 'b' }])).status).toBe(202);
    await run((await answers[codes.indexOf(202)].json()).data.job_id);
    expect((await send(k1, [{ id: a.contactId, name: 'free again' }])).status).toBe(202);
  });

  it('ends the open jobs whose worker died on the last try, and only those, when the next call comes', async () => {
    const key = await newKey(a), idem = { 'idempotency-key': `dead-${randomUUID()}` }, rows = [{ id: a.contactId, name: 'Secret name' }];
    const dead = (await (await send(key, rows, idem)).json()).data.job_id as string;
    const [running, second, third, fourth] = await Promise.all([1, 2, 3, 4].map((n) => accept(key, [{ id: a.contactId, name: `n${n}` }])));
    const set = (id: string, state: string) => q("UPDATE jobs SET status=$2, attempts=5 WHERE type='api.contacts_bulk' AND payload->>'jobId'=$1", [id, state]);
    await set(running, 'running');
    expect((await send(key, [{ id: a.contactId, name: 'x' }])).status).toBe(429);
    await q("UPDATE api_contact_jobs SET status='running' WHERE id=$1", [dead]);
    await set(dead, 'failed');
    expect((await send(key, [{ id: a.contactId, name: 'x' }])).status).toBe(202);
    expect(await row(dead)).toMatchObject({ status: 'failed', items: null, finished_at: expect.any(Date) });
    for (const id of [running, second, third, fourth]) expect(await row(id)).toMatchObject({ status: 'queued', items: [expect.any(Object)] });
    expect((await (await send(key, rows, idem)).json()).data).toEqual({ job_id: dead, status: 'failed', total: 1 });
  });

  it('takes an erased contact out of open jobs, by id, number or number with a trunk 0, and leaves the others', async () => {
    const key = await newKey(a), gone = await contact(a, 'Before', `447${newPhone().slice(-8)}`), kept = await contact(a);
    // Another contact with exactly the number written with a 0 keeps its row.
    const withZero = await contact(a, 'Before', `440${gone.phone.slice(2)}`);
    const byId = await accept(key, [{ id: kept.id, name: 'Kept' }, { id: gone.id, name: 'Secret name' }]);
    const byPhone = await accept(key, [{ phone: `+${gone.phone}`, email: 'secret@example.invalid' }, { phone: `+${withZero.phone}`, name: 'Zero' }]);
    const theirs = await q<{ id: string }>(`INSERT INTO api_contact_jobs(account_id,api_key_id,request_hash,fingerprint,items,total) VALUES($1,$2,$3,'f',$4::jsonb,1) RETURNING id::text AS id`,
      [b.accountId, b.apiKeyId, randomUUID(), JSON.stringify([{ phone: gone.phone, name: 'Theirs' }])]);
    expect(await runContactErasure(a.accountId, { contactId: gone.id })).toMatchObject({ contacts: 1, apiContactJobs: 2 });
    expect((await row(byId)).items).toEqual([{ id: kept.id, name: 'Kept' }, null]);
    expect((await row(byPhone)).items).toEqual([null, { phone: withZero.phone, name: 'Zero' }]);
    expect((await row(theirs[0].id)).items).toEqual([{ phone: gone.phone, name: 'Theirs' }]);
    await run(byId); await run(byPhone);
    expect(await status(key, byId)).toMatchObject({ status: 'done', updated: 1, errors: [{ index: 1, code: 'not_found' }] });
    expect(await status(key, byPhone)).toMatchObject({ status: 'done', updated: 1, errors: [{ index: 0, code: 'not_found' }] });

    // Alone, the number with the 0 names the erased contact too.
    const second = await contact(a, 'Before', `447${newPhone().slice(-8)}`);
    const zero = await accept(key, [{ phone: `+440${second.phone.slice(2)}`, name: 'Secret name' }]);
    await runContactErasure(a.accountId, { contactId: second.id });
    expect((await row(zero)).items).toEqual([null]);
  });

  it('erases a contact whose row a job is writing at that moment', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const key = await newKey(a), gone = await contact(a), next = await contact(a);
    const id = await accept(key, [{ id: gone.id, name: 'Secret name' }, { id: next.id, name: 'Next' }]);
    let erasure: Promise<unknown> = Promise.resolve();
    expect(await whileLocked(gone.id, async () => {
      const pass = run(id, FIRST, stopAfter(1)).catch((error: Error) => error.message);
      await waiting(1);
      erasure = runContactErasure(a.accountId, { contactId: gone.id });
      await waiting(2);
      return { pass };
    })).toBe('Bulk contact update pass failed');
    expect(await erasure).toMatchObject({ contacts: 1, apiContactJobs: 1 });
    expect(await q('SELECT 1 FROM contacts WHERE id=$1', [gone.id])).toEqual([]);
    expect(await row(id)).toMatchObject({ next_index: 1, items: [null, { id: next.id, name: 'Next' }] });
    await run(id);
    expect(await status(key, id)).toMatchObject({ status: 'done', updated: 2 });
  });

  it('records values the database refuses as that row\'s error, and a job whose last try fails ends without its rows; logs hold codes only', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const key = await newKey(a), one = await contact(a), two = await contact(a), name = `Gone soon ${one.phone}`;
    const [field] = await q<{ id: string }>('INSERT INTO custom_fields(account_id,user_id,field_name) VALUES($1,$2,$3) RETURNING id', [a.accountId, a.users.owner.userId, name]);
    const refused = await accept(key, [{ id: one.id, name: 'Secret name', custom_fields: { [name]: 'Secret value' } }, { id: two.id, name: 'Two' }]);
    // The field is deleted after the pass read the workspace's fields, while it waits for the contact.
    await whileLocked(one.id, async () => {
      const pass = run(refused);
      await waiting(1);
      await q('DELETE FROM custom_fields WHERE id=$1', [field.id]);
      return { pass };
    });
    expect(await status(key, refused)).toMatchObject({ status: 'done', updated: 1, errors: [{ index: 0, code: 'not_saved' }] });
    // Nothing of the refused row stays.
    expect(await q('SELECT name FROM contacts WHERE id=$1', [one.id])).toEqual([{ name: 'Before' }]);

    const last = await accept(key, [{ id: one.id, name: 'Secret name' }, { id: two.id, name: 'Never' }]);
    await expect(run(last, LAST, stopAfter(1))).rejects.toThrow('Bulk contact update pass failed');
    expect(await status(key, last)).toMatchObject({ status: 'failed', processed: 1, finished_at: expect.any(String) });
    expect((await row(last)).items).toBeNull();
    expect(JSON.stringify(errors.mock.calls)).not.toContain('Secret');
    expect(errors.mock.calls.at(-1)).toEqual(['[api contacts bulk] pass failed', { jobId: last, code: 'unknown' }]);
  });

  it('retention ends a job open for 24 hours and deletes every job after 7 days', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const key = await newKey(a), age = (id: string, hours: number) => q("UPDATE api_contact_jobs SET created_at=now() - make_interval(hours => $2) WHERE id=$1", [id, hours]);
    const [fresh, stuck, old] = [await accept(key, [{ id: a.contactId, name: 'f' }]), await accept(key, [{ id: a.contactId, name: 's' }]), await accept(key, [{ id: a.contactId, name: 'o' }])];
    await age(fresh, 23); await age(stuck, 25); await age(old, 24 * 7 + 1);
    await runDataRetentionSweep();
    expect((await row(fresh)).status).toBe('queued');
    expect(await row(stuck)).toMatchObject({ status: 'failed', items: null });
    expect(await row(old)).toBeUndefined();
    // Its queued pass finds nothing open.
    await run(stuck); await run(old);
    expect((await row(stuck)).next_index).toBe(0);
  });
});
