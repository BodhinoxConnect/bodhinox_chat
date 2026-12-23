// v3.0-d on a real PostgreSQL: contact field conditions, shifts and Busy in automatic assignment; each switch off; tenancy.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { nextRoundRobinAgent } from '@/lib/automations/round-robin';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantPair } from '@/test/tenancy/fixtures';
import { applyInboundLifecycle } from './lifecycle';
import { createRoutingRule, parseRoutingRuleInput, pickRoutingRule, runReassign, updateRoutingRule, type AssignTo, type RoutingConditions } from './routing';

const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
/** Monday 5 January 2026, 12:00 in India (the test workspace's zone below). */
const MONDAY_NOON = new Date('2026-01-05T06:30:00Z');

describe.skipIf(!fixtureDatabaseUrls())('routing v2 (real database)', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  let owner = '', admin = '', agent = '';
  let serial = 0;
  const account = () => pair.a.accountId;

  const field = async (accountId: string, userId: string) =>
    (await q<{ id: string }>('INSERT INTO custom_fields(account_id,user_id,field_name) VALUES($1,$2,$3) RETURNING id::text AS id', [accountId, userId, `Plan ${randomUUID().slice(0, 8)}`]))[0].id;
  const inbound = async (contact: { city?: string; custom?: [string, string] } = {}) => {
    const [{ id: contactId }] = await q<{ id: string }>("INSERT INTO contacts(account_id,user_id,name,phone,city) VALUES($1,$2,'V2',$3,$4) RETURNING id::text AS id",
      [account(), owner, `9196${String(Date.now() % 1_000_000).padStart(6, '0')}${String(++serial).padStart(3, '0')}`, contact.city ?? null]);
    if (contact.custom)
      await q('INSERT INTO contact_custom_values(account_id,contact_id,custom_field_id,value) VALUES($1,$2,$3,$4)', [account(), contactId, ...contact.custom]);
    const [{ id: conversationId }] = await q<{ id: string }>('INSERT INTO conversations(account_id,user_id,contact_id,last_message_at) VALUES($1,$2,$3,now()) RETURNING id::text AS id',
      [account(), owner, contactId]);
    const [{ id: messageId }] = await q<{ id: string }>(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text)
      VALUES($1,$2,'customer','text','hello') RETURNING id::text AS id`, [account(), conversationId]);
    return { accountId: account(), conversationId, contactId, messageId, text: 'hello' };
  };
  const route = async (contact?: Parameters<typeof inbound>[0]) => (await applyInboundLifecycle(await inbound(contact))).routedTo;
  const rule = (conditions: RoutingConditions, assign_to: AssignTo, reassign: number | null = null) => createRoutingRule(pair.a.users.admin.context,
    { name: 'V2', enabled: true, conditions, assign_to, reassign_after_minutes: reassign });
  const to = (user_id: string): AssignTo => ({ mode: 'member', user_id });
  const everyone = (): AssignTo => ({ mode: 'round_robin', user_ids: [owner, admin, agent] });
  const pick = (at: Date, contactId?: string) => withTenant({ accountId: account(), role: 'owner' }, async (tx) =>
    (await pickRoutingRule(tx, account(), { tagIds: new Set(), text: 'hello', whatsappConfigId: null, withinWorkingHours: true, contactId }, at))?.assignee ?? null,
  getWorkerPrisma());
  const mode = (value: string) => q(`INSERT INTO workspace_inbox_settings(account_id,auto_assign_mode,timezone) VALUES($1,$2,'Asia/Kolkata')
    ON CONFLICT (account_id) DO UPDATE SET auto_assign_mode=$2,timezone='Asia/Kolkata'`, [account(), value]);
  const shift = (userId: string, weekday: string, start: number, end: number) =>
    q('INSERT INTO agent_shifts(account_id,user_id,weekday,start_minute,end_minute) VALUES($1,$2,$3,$4,$5)', [account(), userId, weekday, start, end]);
  const presence = (id: string, busy: boolean) => q(`INSERT INTO member_presence(account_id,user_id,status,last_seen_at,manual_busy) VALUES($1,$2,'online',now(),$3)
    ON CONFLICT (account_id,user_id) DO UPDATE SET status='online',last_seen_at=now(),manual_away=false,manual_busy=$3`, [account(), id, busy]);

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'v30d-routing' });
    owner = pair.a.users.owner.userId; admin = pair.a.users.admin.userId; agent = pair.a.users.agent.userId;
  }, 120_000);
  beforeEach(async () => {
    vi.stubEnv('ROUTING_V2_ENABLED', 'true');
    vi.stubEnv('WORKING_HOURS_V2_ENABLED', 'true');
    vi.stubEnv('AGENT_STATUS_V2_ENABLED', 'true');
    for (const table of ['routing_rules', 'assignment_cursors', 'member_presence', 'agent_shifts']) await q(`DELETE FROM ${table} WHERE account_id=$1`, [account()]);
    await mode('rules');
  });
  afterEach(() => { vi.unstubAllEnvs(); });
  afterAll(async () => {
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('a contact field and a custom field pick the rule; other contacts go on to the next one', async () => {
    const plan = await field(account(), owner);
    await rule({ contact_fields: [{ field: 'city', op: 'equals', value: 'pune' }] }, to(agent));
    await rule({ contact_fields: [{ custom_field_id: plan, op: 'contains', value: 'gold' }] }, to(admin));
    await rule({}, to(owner));
    expect(await route({ city: ' Pune ' })).toBe(agent);
    expect(await route({ custom: [plan, 'GOLD plus'] })).toBe(admin);
    expect(await route({ city: 'Mumbai', custom: [plan, 'silver'] })).toBe(owner);
    expect(await route()).toBe(owner);
  });

  it('matches nothing while the switch is off, or once its custom field is deleted', async () => {
    const plan = await field(account(), owner);
    await rule({ contact_fields: [{ custom_field_id: plan, op: 'is_not_set' }] }, to(agent));
    await rule({}, to(owner));
    expect(await route()).toBe(agent);
    vi.stubEnv('ROUTING_V2_ENABLED', '');
    expect(await route()).toBe(owner);
    vi.stubEnv('ROUTING_V2_ENABLED', 'true');
    await q('DELETE FROM custom_fields WHERE id=$1', [plan]);
    expect(await route()).toBe(owner);
  });

  it('lets a rule with contact conditions be turned off and renamed while the switch is off, but not change them', async () => {
    const plan = await field(account(), owner);
    const saved = await rule({ contact_fields: [{ field: 'city', op: 'equals', value: 'pune' }, { custom_field_id: plan, op: 'is_set' }] }, to(agent));
    const other = await rule({}, to(agent));
    const put = (id: string, change: object, tenant = pair.a.users.admin.context) =>
      updateRoutingRule(tenant, id, parseRoutingRuleInput({ ...saved, ...change }, true));
    vi.stubEnv('ROUTING_V2_ENABLED', '');
    expect(await put(saved.id, { enabled: false, name: 'Paused' })).toMatchObject({ enabled: false, name: 'Paused', conditions: saved.conditions });
    await expect(put(saved.id, { conditions: { contact_fields: [{ field: 'city', op: 'equals', value: 'delhi' }] } })).rejects.toMatchObject({ code: 'invalid_conditions' });
    await expect(put(other.id, {})).rejects.toMatchObject({ code: 'invalid_conditions' });
    await expect(put(saved.id, {}, pair.b.users.admin.context)).rejects.toMatchObject({ code: 'not_found', status: 404 });
    // Its custom field is gone: the sheet cannot remove the condition now, so the rule can still be turned off.
    await q('DELETE FROM custom_fields WHERE id=$1', [plan]);
    expect((await put(saved.id, { enabled: false })).enabled).toBe(false);
    vi.stubEnv('ROUTING_V2_ENABLED', 'true');
    await expect(put(saved.id, { enabled: false })).rejects.toMatchObject({ code: 'unknown_field' });
  });

  it("refuses another workspace's custom field, and reads no facts of its contact", async () => {
    const theirs = await field(pair.b.accountId, pair.b.users.owner.userId);
    await expect(rule({ contact_fields: [{ custom_field_id: theirs, op: 'is_set' }] }, to(agent))).rejects.toMatchObject({ code: 'unknown_field', status: 400 });
    await rule({ contact_fields: [{ field: 'phone', op: 'is_set' }] }, to(agent));
    expect(await pick(new Date(), pair.b.contactId)).toBeNull();
    expect(await pick(new Date(), pair.a.contactId)).toBe(agent);
  });

  it('skips members outside their shift in round robin, team and basic mode, at the time of the pick', async () => {
    await shift(owner, 'mon', 18 * 60, 20 * 60);
    await shift(admin, 'mon', 9 * 60, 18 * 60);
    // Sunday 22:00 to Monday 13:00 is over midnight; the agent is still on at noon.
    await shift(agent, 'sun', 22 * 60, 13 * 60);
    await rule({}, everyone());
    expect(new Set([await pick(MONDAY_NOON), await pick(MONDAY_NOON), await pick(MONDAY_NOON)])).toEqual(new Set([admin, agent]));
    // 14:00: only the admin; 19:00: only the owner; 23:00: nobody.
    expect(await pick(new Date('2026-01-05T08:30:00Z'))).toBe(admin);
    expect(await pick(new Date('2026-01-05T13:30:00Z'))).toBe(owner);
    expect(await pick(new Date('2026-01-05T17:30:00Z'))).toBeNull();

    await q('DELETE FROM routing_rules WHERE account_id=$1', [account()]);
    const [team] = await q<{ id: string }>('INSERT INTO teams(account_id,name) VALUES($1,$2) RETURNING id::text AS id', [account(), `V2 ${randomUUID().slice(0, 8)}`]);
    await q('INSERT INTO team_members(account_id,team_id,user_id) VALUES($1,$2,$3),($1,$2,$4)', [account(), team.id, owner, admin]);
    await rule({}, { mode: 'team', team_id: team.id });
    expect([await pick(MONDAY_NOON), await pick(MONDAY_NOON)]).toEqual([admin, admin]);

    await mode('basic');
    for (const id of [owner, admin, agent]) await presence(id, false);
    expect(new Set([await pick(MONDAY_NOON), await pick(MONDAY_NOON), await pick(MONDAY_NOON)])).toEqual(new Set([admin, agent]));
  });

  it.each(['ROUTING_V2_ENABLED', 'WORKING_HOURS_V2_ENABLED'])('skips nobody for shifts while %s is off', async (name) => {
    vi.stubEnv(name, '');
    // On a day that is never today or yesterday for these picks.
    for (const id of [owner, admin, agent]) await shift(id, 'thu', 60, 120);
    await rule({}, everyone());
    expect(new Set([await pick(MONDAY_NOON), await pick(MONDAY_NOON), await pick(MONDAY_NOON)])).toEqual(new Set([owner, admin, agent]));
  });

  it('passes a rule for one member who is off shift, and the round robin of automations skips them', async () => {
    await rule({}, to(agent));
    await rule({}, everyone());
    await shift(agent, 'tue', 60, 120);
    expect(new Set([await pick(MONDAY_NOON), await pick(MONDAY_NOON), await pick(MONDAY_NOON)])).toEqual(new Set([owner, admin]));
    expect(await pick(new Date('2026-01-05T20:00:00Z'))).toBe(agent);

    // The automations pick is always "now": a minute-long shift twelve hours away is off shift at any time of day.
    await q('DELETE FROM agent_shifts WHERE account_id=$1', [account()]);
    const [{ day, minute }] = await q<{ day: string; minute: number }>(`SELECT lower(to_char(t,'Dy')) AS day,(extract(hour FROM t)*60+extract(minute FROM t))::int AS minute
      FROM (SELECT (now() AT TIME ZONE 'Asia/Kolkata') + interval '12 hours' AS t) later`);
    await shift(agent, day, Math.min(minute, 1438), Math.min(minute, 1438) + 1);
    const turns = async () => new Set([await nextRoundRobinAgent(account()), await nextRoundRobinAgent(account()), await nextRoundRobinAgent(account())]);
    expect(await turns()).toEqual(new Set([owner, admin]));
    vi.stubEnv('ROUTING_V2_ENABLED', '');
    expect(await turns()).toEqual(new Set([owner, admin, agent]));
  });

  it('the reassign hand-off passes a member who is off shift', async () => {
    const { id } = await rule({}, everyone(), 5);
    await shift(admin, 'tue', 60, 120);
    const chat = await inbound();
    await q('UPDATE conversations SET assigned_agent_id=$2 WHERE id=$1', [chat.conversationId, owner]);
    const job = { conversationId: chat.conversationId, ruleId: id, assignee: owner, cycle: 0, attempt: 0, assignedAt: new Date(Date.now() - 60_000).toISOString() };
    expect(await runReassign(account(), job, MONDAY_NOON)).toBe('reassigned');
    expect((await q('SELECT assigned_agent_id::text AS id FROM conversations WHERE id=$1', [chat.conversationId]))[0].id).toBe(agent);
  });

  it('gives no automatic chat to anyone while everyone is Busy, and ignores Busy while the switch is off', async () => {
    const { id } = await rule({}, everyone(), 5);
    for (const member of [owner, admin, agent]) await presence(member, true);
    const chat = await inbound();
    expect(await applyInboundLifecycle(chat)).toMatchObject({ routedTo: null, state: 'requesting' });
    expect((await q('SELECT assigned_agent_id,lifecycle_state FROM conversations WHERE id=$1', [chat.conversationId]))[0]).toEqual({ assigned_agent_id: null, lifecycle_state: 'requesting' });
    expect(await nextRoundRobinAgent(account())).toBeNull();
    await q('UPDATE conversations SET assigned_agent_id=$2 WHERE id=$1', [chat.conversationId, owner]);
    const job = { conversationId: chat.conversationId, ruleId: id, assignee: owner, cycle: 0, attempt: 0, assignedAt: new Date(Date.now() - 60_000).toISOString() };
    expect(await runReassign(account(), job)).toBe('no_member');
    await mode('basic');
    expect(await route()).toBeNull();

    vi.stubEnv('AGENT_STATUS_V2_ENABLED', '');
    expect(await route()).not.toBeNull();
    expect(await nextRoundRobinAgent(account())).not.toBeNull();
    await mode('rules');
    expect(await route()).not.toBeNull();
  });
});
