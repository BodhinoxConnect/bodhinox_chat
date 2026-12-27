// ca3-c on PostgreSQL through the real worker role: every reason why the AI may not phone somebody, one at a time, and the trunk a line calls out
// through. Nothing is dialled. The rules that allow a call exist only here, as an argument. Every id, number and price is invented.
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { istDay } from '@/lib/billing/reconciliation';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls } from '@/test/tenancy/fixtures';
import { q, resetVoice, setUpVoice, type VoiceTenant } from '@/test/tenancy/voice';
import { addCallToDnc } from './dnc-list';
import { changeVoiceLineTrunk, createVoiceLine, setVoiceLineOutboundTrunk } from './lines';
import { assertVoiceOutboundAllowed, voiceOutboundCheck } from './outbound-gate';
import type { OutboundDial, OutboundRules } from './outbound-rules';

const STAFF = `gate-${randomUUID().slice(0, 8)}@example.invalid`, REASON = 'Written by a database test';
const NUMBER = '919000012345';
const newTrunk = () => `ST_${randomBytes(6).toString('hex')}`;
const newId = (start: string) => `${start}${randomUUID().replaceAll('-', '').slice(0, 18).toUpperCase()}`;
const allow: OutboundRules = async () => null;

describe.skipIf(!fixtureDatabaseUrls())('the gate for calls out on PostgreSQL (ca3-c)', { timeout: 120_000 }, () => {
  let a: VoiceTenant, b: VoiceTenant, trunk: string, contactId: string;
  const accounts = () => [a.accountId, b.accountId];

  const contact = async (t: VoiceTenant, phone: string) => (await q<{ id: string }>(
    "INSERT INTO contacts(account_id, user_id, phone, name) VALUES($1, $2, $3, 'Gate test') RETURNING id::text", [t.accountId, t.users.owner.userId, phone]))[0].id;
  const dial = (over: Partial<OutboundDial> = {}): OutboundDial => ({ accountId: a.accountId, contactId, lineId: a.lineId, channel: 'pstn', purpose: 'service', ...over });
  const ask = (over: Partial<OutboundDial> = {}, rules: OutboundRules | undefined = allow) => {
    const asked = dial(over);
    return withTenant({ accountId: asked.accountId, role: 'owner' }, (tx) => voiceOutboundCheck(tx, asked, rules), getWorkerPrisma());
  };
  const allowed = () => ({ phoneNumber: NUMBER, lineNumber: a.number, trunkId: trunk, agentId: a.agentId });
  /** The code while the change stands; without it the call is allowed again. */
  const during = async (code: string, change: string, undo: string, args: unknown[] = [a.accountId]) => {
    await q(change, args);
    expect(await ask(), change).toBe(code);
    await q(undo, args);
    expect(await ask(), undo).toEqual(allowed());
  };
  const line = (set: string) => `UPDATE voice_lines SET ${set} WHERE account_id = $1`;
  const approval = (set: string) => `UPDATE voice_provider_accounts SET ${set} WHERE account_id = $1`;

  /** Everything a call out needs, but the rules. */
  async function ready(t: VoiceTenant): Promise<string> {
    const out = newTrunk();
    await q('SELECT crm_platform_voice_provider_link($1, $2, $3, $4, $5)', [t.accountId, newId('SA'), newId('CA'), STAFF, REASON]);
    await q("UPDATE voice_provider_accounts SET kyc_status = 'accepted', checked_at = now() WHERE account_id = $1", [t.accountId]);
    await q('SELECT crm_platform_voice_declaration_set($1, $2::date, $3, false, $4, $5, true)', [t.lineId, istDay(new Date()), 'REF-1', STAFF, REASON]);
    await setVoiceLineOutboundTrunk({ accountId: t.accountId }, t.lineId, out);
    return out;
  }

  beforeEach(async () => {
    for (const [name, value] of Object.entries({ VOICE_AGENT_ENABLED: 'true', AI_ENABLED: 'true', VOICE_WALLET_ENABLED: 'true', VOICE_LINES_ENABLED: 'true',
      VOICE_OUTBOUND_ENABLED: 'true', VOICE_DIALING_PAUSED: '' })) vi.stubEnv(name, value);
    const pair = await createTenantPair({ label: 'voicegate' });
    [a, b] = [await setUpVoice(pair.a), await setUpVoice(pair.b)];
    await resetVoice([a, b]);
    trunk = await ready(a);
    contactId = await contact(a, `+${NUMBER}`);
  }, 60_000);
  afterEach(async () => {
    vi.unstubAllEnvs();
    await q('DELETE FROM voice_rate_cards WHERE created_by_email = $1', [STAFF]);
    await cleanupTenants(accounts());
  });
  afterAll(async () => { await closeFixture(); await disconnectDatabases(); });

  it('says what may be dialled only when nothing is missing, and the real rules never do', async () => {
    expect(await ask()).toEqual(allowed());
    for (const purpose of ['service', 'transactional', 'promotional'] as const) {
      const asked = dial({ purpose });
      // As the job asks: no rules are passed.
      expect(await withTenant({ accountId: a.accountId, role: 'owner' }, (tx) => voiceOutboundCheck(tx, asked), getWorkerPrisma())).toBe('rules_missing');
      await expect(withTenant({ accountId: a.accountId, role: 'owner' }, (tx) => assertVoiceOutboundAllowed(tx, asked), getWorkerPrisma()))
        .rejects.toMatchObject({ name: 'NotDispatchedError', message: 'rules_missing' });
    }
    // Rules that answer nothing allow nothing.
    for (const answer of [undefined, '', false, true, 1, {}, ['x']]) expect(await ask({}, (async () => answer) as unknown as OutboundRules), JSON.stringify(answer)).toBe('rules_missing');
  });

  it('refuses for the switches', async () => {
    vi.stubEnv('VOICE_OUTBOUND_ENABLED', '');
    expect(await ask()).toBe('switch_off');
    vi.stubEnv('VOICE_OUTBOUND_ENABLED', 'true');
    vi.stubEnv('VOICE_DIALING_PAUSED', 'yes');
    expect(await ask()).toBe('paused');
    vi.stubEnv('VOICE_DIALING_PAUSED', 'false');
    vi.stubEnv('VOICE_WALLET_ENABLED', '');
    expect(await ask()).toBe('wallet_off');
  });

  it('refuses for the workspace and its agent', async () => {
    await during('line_off', 'UPDATE voice_settings SET enabled = false WHERE account_id = $1', 'UPDATE voice_settings SET enabled = true WHERE account_id = $1');
    await during('no_agent', 'UPDATE ai_agents SET enabled = false WHERE account_id = $1', 'UPDATE ai_agents SET enabled = true WHERE account_id = $1');
    await during('no_agent', line('agent_id = NULL'), line('agent_id = (SELECT id FROM ai_agents WHERE account_id = $1)'));
    await during('plan_off', `UPDATE account_entitlement_overrides SET features = '{"voice_agent":false}' WHERE account_id = $1`,
      `UPDATE account_entitlement_overrides SET features = '{"voice_agent":true}' WHERE account_id = $1`);
    await during('workspace_suspended', "INSERT INTO account_lifecycle(account_id, status, deletion_requested_at, purge_after) VALUES($1, 'closing', now(), now() + interval '30 days')",
      'DELETE FROM account_lifecycle WHERE account_id = $1');
    await during('workspace_suspended', 'UPDATE accounts SET is_demo = true WHERE id = $1', 'UPDATE accounts SET is_demo = false WHERE id = $1');
  });

  it('refuses for the line, its approval, its rent and its trunk', async () => {
    await during('line_gone', line('deleted_at = now()'), line('deleted_at = NULL'));
    await during('line_not_active', line("status = 'paused'"), line("status = 'active'"));
    await during('kyc_missing', approval("kyc_status = 'submitted'"), approval("kyc_status = 'accepted'"));
    await during('declaration_missing', "UPDATE voice_line_declarations SET withdrawn_at = now(), withdrawn_by_email = 'ops@example.invalid' WHERE account_id = $1",
      'UPDATE voice_line_declarations SET withdrawn_at = NULL, withdrawn_by_email = NULL WHERE account_id = $1');
    await during('kyc_stale', approval("checked_at = now() - interval '73 hours'"), approval("checked_at = now() - interval '71 hours'"));
    // A wrong clock must not keep it fresh for ever.
    await during('kyc_stale', approval("checked_at = now() + interval '1 hour'"), approval('checked_at = now()'));
    await during('kyc_stale', approval('checked_at = NULL'), approval('checked_at = now()'));
    await during('no_trunk', line('sip_outbound_trunk_id = NULL'), `UPDATE voice_lines SET sip_outbound_trunk_id = '${trunk}' WHERE account_id = $1`);
    // A month is asked for only while calls have a price too.
    await q('SELECT crm_platform_voice_price_set($1, NULL, $2, $3)', [600, STAFF, REASON]);
    await q("INSERT INTO voice_rate_cards(item, paise, valid_from, created_by_email) VALUES('number_month', 5000, now() - interval '90 days', $1)", [STAFF]);
    await during('rent_due', line('rent_paid_to = current_date - 20'), line('rent_paid_to = current_date + 5'));
  });

  it('shows the line\'s number in its usual spelling, or refuses', async () => {
    await q(line('phone_number = $2'), [a.accountId, `910${a.number.slice(2)}`]);
    expect(await ask()).toEqual(allowed());
    // Without its country code, and of another country.
    for (const number of [a.number.slice(2), '14155550123']) {
      await q(line('phone_number = $2'), [a.accountId, number]);
      expect(await ask(), number).toBe('line_number_unclear');
    }
  });

  it('refuses a blocked contact, as every automatic send does', async () => {
    await during('contact_blocked', 'UPDATE contacts SET blocked_at = now() WHERE account_id = $1', 'UPDATE contacts SET blocked_at = NULL WHERE account_id = $1');
  });

  it('refuses while the owner wants to give the number back', async () => {
    // Only the owner may set it (a trigger), so as the owner.
    const owner = { accountId: a.accountId, userId: a.users.owner.userId, role: 'owner' as const };
    await withTenant(owner, (tx) => tx.$executeRaw`UPDATE voice_lines SET release_requested_at = now() WHERE id = ${a.lineId}::uuid`, getPrisma());
    expect(await ask()).toBe('line_leaving');
  });

  it('refuses a number it cannot be sure of, and guesses no country', async () => {
    const of = async (phone: string) => ask({ contactId: await contact(a, phone) });
    expect(await of('')).toBe('no_number');
    expect(await ask({ contactId: randomUUID() })).toBe('no_number');
    for (const phone of ['9000012345', '+14155550123', '+911123456789', '+91900001234', '+9190000123456', '112', '09000012345']) expect(await of(phone), phone).toBe('number_unclear');
  });

  it('compares numbers in one spelling only', async () => {
    const zero = await contact(a, '+91 0 90000 12345');
    expect(await ask({ contactId: zero })).toEqual(allowed());
    await q("INSERT INTO voice_dnc_entries(account_id, phone_number, source) VALUES($1, $2, 'staff')", [a.accountId, NUMBER]);
    expect(await ask({ contactId: zero })).toBe('do_not_call');
  });

  it('never phones a line of ours, of any workspace, in either spelling, nor one we still rent', async () => {
    for (const t of [a, b]) expect(await ask({ contactId: await contact(a, `+${t.number}`) })).toBe('number_is_ours');
    const other = `9122${String(randomInt(1e8)).padStart(8, '0')}`, ours = await contact(a, `+${other}`);
    expect(await ask({ contactId: ours })).toMatchObject({ phoneNumber: other });
    await q('UPDATE voice_lines SET phone_number = $2, deleted_at = now() WHERE id = $1', [b.lineId, `910${other.slice(2)}`]);
    expect(await ask({ contactId: ours })).toBe('number_is_ours');
    await q('UPDATE voice_lines SET provider_released_at = now() WHERE id = $1', [b.lineId]);
    expect(await ask({ contactId: ours })).toMatchObject({ phoneNumber: other });
  });

  it('obeys the do-not-call list, also an entry that is hidden because its contact was erased', async () => {
    const [entry] = await q<{ id: string }>("INSERT INTO voice_dnc_entries(account_id, phone_number, source) VALUES($1, $2, 'staff') RETURNING id::text", [a.accountId, NUMBER]);
    expect(await ask()).toBe('do_not_call');
    await q('UPDATE voice_dnc_entries SET erased_at = now() WHERE id = $1', [entry.id]);
    expect(await ask()).toBe('do_not_call');
    await q('UPDATE voice_dnc_entries SET removed_at = now() WHERE id = $1', [entry.id]);
    expect(await ask()).toEqual(allowed());
    // Another workspace's list is another wish.
    await q("INSERT INTO voice_dnc_entries(account_id, phone_number, source) VALUES($1, $2, 'staff')", [b.accountId, NUMBER]);
    expect(await ask()).toEqual(allowed());
  });

  it('finds a listed person under every spelling the list can hold, seen or hidden', async () => {
    const add = (phone: string) => q<{ id: string }>("INSERT INTO voice_dnc_entries(account_id, phone_number, source) VALUES($1, $2, 'staff') RETURNING id::text", [a.accountId, phone]);
    const number = '919811100022';
    contactId = await contact(a, `+${number}`);
    // As saved: without the country code, with it twice, with two zeros after it, and without the area code.
    for (const phone of [number, number.slice(2), `91${number}`, `9100${number.slice(2)}`, number.slice(4)]) {
      const [{ id }] = await add(phone);
      expect(await ask(), phone).toBe('do_not_call');
      await q('UPDATE voice_dnc_entries SET erased_at = now() WHERE id = $1', [id]);
      expect(await ask(), `${phone}, hidden`).toBe('do_not_call');
      await q('UPDATE voice_dnc_entries SET removed_at = now() WHERE id = $1', [id]);
      expect(await ask(), `${phone}, removed`).toMatchObject({ phoneNumber: number });
    }
    // The table takes no other spelling of it.
    for (const phone of [`0${number.slice(2)}`, `00${number}`, `910${number.slice(2)}`]) await expect(add(phone), phone).rejects.toMatchObject({ code: '23514' });
    // Another person's.
    await add(NUMBER);
    expect(await ask()).toMatchObject({ phoneNumber: number });
  });

  it('a contact saved without its country code and listed from a call stops the same person saved with it', async () => {
    const bare = await contact(a, NUMBER.slice(2));
    const [call] = await q<{ id: string }>(`INSERT INTO voice_calls(account_id, channel, direction, status, line_id, contact_id, livekit_call_id, max_call_seconds)
      VALUES($1, 'pstn', 'inbound', 'ringing', $2, $3, $4, 300) RETURNING id::text`, [a.accountId, a.lineId, bare, `SCL_${randomUUID()}`]);
    expect(await ask()).toEqual(allowed());
    await addCallToDnc({ accountId: a.accountId, userId: a.users.owner.userId, role: 'owner' }, call.id);
    expect(await ask()).toBe('do_not_call');
  });

  it('takes nothing of another workspace, and gives the app role no yes', async () => {
    await ready(b);
    const theirs = await contact(b, `+${NUMBER}`);
    expect(await ask({ lineId: b.lineId })).toBe('line_gone');
    expect(await ask({ contactId: theirs })).toBe('no_number');
    // The workspace of the transaction counts, not the one that is named.
    const named = dial({ accountId: b.accountId, lineId: b.lineId, contactId: theirs });
    expect(await withTenant({ accountId: a.accountId, role: 'owner' }, (tx) => voiceOutboundCheck(tx, named, allow), getWorkerPrisma())).toBe('line_gone');
    await expect(withTenant({ accountId: a.accountId, userId: a.users.owner.userId, role: 'owner' }, (tx) => voiceOutboundCheck(tx, dial(), allow), getPrisma())).rejects.toThrow();
  });

  describe('the trunk for calls out', () => {
    const set = (t: VoiceTenant, id: string, lineId = t.lineId) => setVoiceLineOutboundTrunk({ accountId: t.accountId }, lineId, id);
    const lines = () => q('SELECT id::text, status, sip_trunk_id, sip_outbound_trunk_id AS out FROM voice_lines WHERE account_id = ANY($1::uuid[]) ORDER BY id', [accounts()]);
    const audits = () => q("SELECT account_id::text, resource_id, metadata FROM audit_logs WHERE account_id = ANY($1::uuid[]) AND action = 'voice.line.outbound_trunk_changed' ORDER BY created_at", [accounts()]);

    it('is set without stopping the line, and the audit names neither trunk nor number', async () => {
      const row = { account_id: a.accountId, resource_id: a.lineId, metadata: { via: 'operator_command' } }, next = newTrunk();
      expect(await audits()).toEqual([row]);
      await set(a, trunk);
      expect(await audits()).toEqual([row]);
      await set(a, next);
      expect(await audits()).toEqual([row, row]);
      expect((await lines()).find((l) => l.id === a.lineId)).toEqual({ id: a.lineId, status: 'active', sip_trunk_id: a.trunk, out: next });
    });

    it('never serves two lines, and a refusal writes nothing', async () => {
      const before = [await lines(), await audits()];
      await expect(set(b, trunk)).rejects.toMatchObject({ code: 'already_in_use' });
      await expect(set(a, a.trunk)).rejects.toMatchObject({ code: 'already_in_use' });
      await expect(set(a, 'a b')).rejects.toMatchObject({ code: 'invalid_trunk' });
      await expect(set(a, newTrunk(), b.lineId)).rejects.toMatchObject({ code: 'line_not_found' });
      expect([await lines(), await audits()]).toEqual(before);
      // A removed line gives it back, and can get no other.
      await q('UPDATE voice_lines SET deleted_at = now() WHERE id = $1', [a.lineId]);
      await expect(set(a, newTrunk())).rejects.toMatchObject({ code: 'line_not_found' });
      await set(b, trunk);
    });

    it('a trunk for calls in is never one for calls out, on any line of the workspace', async () => {
      vi.stubEnv('VOICE_LINES_ENABLED', '');
      await q('DELETE FROM voice_provider_accounts WHERE account_id = $1', [a.accountId]);
      const ctx = { accountId: a.accountId }, own = (sipTrunkId: string) => createVoiceLine(ctx, { label: 'Second', phoneNumber: `9122${String(randomInt(1e8)).padStart(8, '0')}`, sipTrunkId });
      await expect(own(trunk)).rejects.toMatchObject({ code: 'already_in_use' });
      const theirs = newTrunk(), { id } = await own(theirs), before = [await lines(), await audits()];
      await expect(set(a, theirs)).rejects.toMatchObject({ code: 'already_in_use' });
      await expect(changeVoiceLineTrunk(ctx, id, trunk)).rejects.toMatchObject({ code: 'already_in_use' });
      expect([await lines(), await audits()]).toEqual(before);
      // One that a removed line had is free.
      await q('UPDATE voice_lines SET deleted_at = now() WHERE id = $1', [id]);
      await set(a, theirs);
    });
  });
});
