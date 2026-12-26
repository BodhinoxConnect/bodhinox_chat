/// <reference types="vite/client" />
// v3.0-c on a real PostgreSQL: which hours apply (number, team, workspace, holidays, shifts), who may change them, tenancy,
// and the away reply that stays once per closed stretch, to the customer or as a private note.
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock('@/lib/flows/meta-send', async (original) => ({ ...(await original<typeof import('@/lib/flows/meta-send')>()), engineSendText: h.send }));

import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { databaseAdmin } from '@/lib/flows/admin-client';
import { dateReplyFor } from '@/lib/flows/engine/date-step';
import { findEntryFlow } from '@/lib/flows/engine/entry';
import type { FlowNodeRow, FlowRunRow } from '@/lib/flows/types';
import { createTeam, deleteTeam } from '@/lib/teams/teams';
import { clearWidgetGateCache, widgetGate } from '@/lib/webchat/public-config';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantPair } from '@/test/tenancy/fixtures';
import { sendAwayMessage } from './away-message';
import { isOpen, scheduleFor, type ChatHoursScope, type HoursScope } from './hours';
import { addHoliday, listHours, MAX_HOLIDAYS, removeHoliday, setMemberShifts, setOverride } from './hours-settings';
import { loadInboxSettings, parseInboxSettingsInput, saveInboxSettings } from './inbox-settings';
import { applyInboundLifecycle } from './lifecycle';
import { createRoutingRule, deleteRoutingRule } from './routing';
import { WEEKDAYS } from './working-hours';

const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
const TABLES = ['workspace_holidays', 'working_hours_overrides', 'agent_shifts'];
/** Open every day in one hour of the day (UTC), so the hour tells which week was used. */
const hourWeek = (hour: number) => Object.fromEntries(WEEKDAYS.map((d) => [d, [{ start: `${String(hour).padStart(2, '0')}:00`, end: `${String(hour + 1).padStart(2, '0')}:00` }]]));
const WORKSPACE = 9, NUMBER = 11, TEAM = 13, TEAM2 = 15;
const at = (hour: number) => new Date(Date.UTC(2027, 5, 15, hour, 30)); // Tuesday 15 June 2027

describe.skipIf(!fixtureDatabaseUrls())('working hours v2 (real database)', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  let serial = 0;
  let admin: TenantContext;
  let agent = '';
  const account = () => pair.a.accountId;
  const worker = <T>(work: (tx: TenantTransaction) => Promise<T>, accountId = account()) => withTenant({ accountId, role: 'owner' }, work, getWorkerPrisma());
  const open = (scope: HoursScope, when: Date) => worker((tx) => isOpen(tx, account(), scope, when));
  /** The hour in which a chat scope is open. */
  const openHour = async (scope: ChatHoursScope) => {
    const schedule = await worker((tx) => scheduleFor(tx, account(), scope));
    return Number(schedule.working_hours.tue?.[0].start.slice(0, 2));
  };
  const chat = async (over: { instagram?: string; assignee?: string | null } = {}) => {
    const [contact] = await q<{ id: string }>("INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,'Hours',$3) RETURNING id::text AS id",
      [account(), pair.a.users.owner.userId, `9197${String(Date.now() % 1_000_000).padStart(6, '0')}${String(++serial).padStart(3, '0')}`]);
    const [row] = await q<{ id: string }>(`INSERT INTO conversations(account_id,user_id,contact_id,last_message_at,assigned_agent_id,channel,whatsapp_config_id,instagram_account_id)
      VALUES($1,$2,$3,now(),$4,$5,$6,$7) RETURNING id::text AS id`,
      [account(), pair.a.users.owner.userId, contact.id, over.assignee ?? null,
        over.instagram ? 'instagram' : 'whatsapp', over.instagram ? null : pair.a.whatsappConfigId, over.instagram ?? null]);
    return { contactId: contact.id, conversationId: row.id };
  };
  const conversation = async (over: Parameters<typeof chat>[0] = {}) => ({ kind: 'conversation' as const, conversationId: (await chat(over)).conversationId });
  const settings = (week: unknown, over: { mode?: string; away?: boolean } = {}) => q(`INSERT INTO workspace_inbox_settings(account_id,timezone,working_hours,away_message_enabled,away_message,away_reply_mode)
    VALUES($1,'UTC',$2,$3,'Back soon',$4) ON CONFLICT (account_id) DO UPDATE SET timezone='UTC',working_hours=$2,away_message_enabled=$3,away_message='Back soon',away_reply_mode=$4`,
    [account(), JSON.stringify(week), over.away ?? false, over.mode ?? 'customer']);

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'v30c-hours' });
    admin = pair.a.users.admin.context;
    agent = pair.a.users.agent.userId;
  }, 120_000);
  beforeEach(async () => {
    process.env.WORKING_HOURS_V2_ENABLED = 'true';
    h.send.mockReset().mockImplementation(async () => ({ whatsapp_message_id: `wamid.${randomUUID()}` }));
    for (const table of [...TABLES, 'teams']) await q(`DELETE FROM ${table} WHERE account_id=ANY($1::uuid[])`, [[account(), pair.b.accountId]]);
    await settings(hourWeek(WORKSPACE));
  });
  afterAll(async () => {
    delete process.env.WORKING_HOURS_V2_ENABLED;
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('uses the number, then the team of the assignee, then the workspace', async () => {
    const team = await createTeam(admin, { name: 'First', member_ids: [agent] });
    const second = await createTeam(admin, { name: 'Second', member_ids: [agent] });
    const assigned = await conversation({ assignee: agent });
    const unassigned = await conversation();
    expect(await openHour(assigned)).toBe(WORKSPACE);
    await setOverride(admin, { scope: 'team', id: second.id, week: hourWeek(TEAM2) });
    expect(await openHour(assigned)).toBe(TEAM2);
    // Two teams with hours: the one created first.
    await setOverride(admin, { scope: 'team', id: team.id, week: hourWeek(TEAM) });
    expect(await openHour(assigned)).toBe(TEAM);
    expect(await openHour(unassigned)).toBe(WORKSPACE);
    await setOverride(admin, { scope: 'number', id: pair.a.whatsappConfigId, week: hourWeek(NUMBER) });
    expect(await openHour(assigned)).toBe(NUMBER);
    expect(await openHour(unassigned)).toBe(NUMBER);
    // An Instagram chat has no number: it starts at the team.
    const [{ id: instagram }] = await q<{ id: string }>(`INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id)
      VALUES($1,$2,'shop','test-only','{}',$3) RETURNING id::text AS id`, [account(), `85${Date.now()}`, pair.a.users.owner.userId]);
    expect(await openHour(await conversation({ instagram, assignee: agent }))).toBe(TEAM);
    expect(await openHour(await conversation({ instagram }))).toBe(WORKSPACE);
    expect(await openHour({ kind: 'number', whatsappConfigId: pair.a.whatsappConfigId })).toBe(NUMBER);
    expect(await openHour({ kind: 'team', teamId: team.id })).toBe(TEAM);
    expect(await openHour({ kind: 'workspace' })).toBe(WORKSPACE);
    expect(await openHour({ kind: 'team', teamId: 'nonsense' })).toBe(WORKSPACE);
    // A stored week without an open day falls through.
    await q("UPDATE working_hours_overrides SET week='{\"mon\":[]}' WHERE account_id=$1 AND scope_type='number'", [account()]);
    expect(await openHour(assigned)).toBe(TEAM);
    expect(await open(assigned, at(TEAM))).toBe(true);
    expect(await open(assigned, at(WORKSPACE))).toBe(false);
  });

  it('a holiday closes number, team and workspace, but no member', async () => {
    const team = await createTeam(admin, { name: 'Sales', member_ids: [agent] });
    await setOverride(admin, { scope: 'team', id: team.id, week: hourWeek(TEAM) });
    await setOverride(admin, { scope: 'number', id: pair.a.whatsappConfigId, week: hourWeek(NUMBER) });
    await setMemberShifts(admin, agent, { tue: [{ start: '08:00', end: '20:00' }] });
    const scopes: [HoursScope, number][] = [[{ kind: 'workspace' }, WORKSPACE], [{ kind: 'team', teamId: team.id }, TEAM],
      [{ kind: 'number', whatsappConfigId: pair.a.whatsappConfigId }, NUMBER], [await conversation(), NUMBER], [{ kind: 'member', userId: agent }, WORKSPACE]];
    for (const [scope, hour] of scopes) expect(await open(scope, at(hour)), scope.kind).toBe(true);
    await addHoliday(admin, { name: 'Founding day', date: '2020-06-15', yearly: true });
    for (const [scope, hour] of scopes) expect(await open(scope, at(hour)), scope.kind).toBe(scope.kind === 'member');
  });

  it('judges a member by shifts, over midnight; without shifts always on', async () => {
    const member = { kind: 'member' as const, userId: agent };
    expect(await open(member, at(3))).toBe(true);
    expect(await setMemberShifts(admin, agent, { mon: [{ start: '22:00', end: '06:00' }], tue: [{ start: '18:00', end: '00:00' }] }))
      .toEqual({ mon: [{ start: '22:00', end: '06:00' }], tue: [{ start: '18:00', end: '24:00' }] });
    expect([await open(member, at(3)), await open(member, at(6)), await open(member, at(23))]).toEqual([true, false, true]);
    expect((await listHours(pair.a.users.viewer.context)).shifts).toEqual({ [agent]: { mon: [{ start: '22:00', end: '06:00' }], tue: [{ start: '18:00', end: '24:00' }] } });
    await setMemberShifts(admin, agent, {});
    expect(await open(member, at(6))).toBe(true);
  });

  it('switch off: the workspace week only, and every member on shift, whatever is stored', async () => {
    await setOverride(admin, { scope: 'number', id: pair.a.whatsappConfigId, week: hourWeek(NUMBER) });
    await setMemberShifts(admin, agent, { mon: [{ start: '09:00', end: '10:00' }] });
    await addHoliday(admin, { name: 'Today', date: '2027-06-15', yearly: false });
    delete process.env.WORKING_HOURS_V2_ENABLED;
    const scope = await conversation();
    expect(await worker((tx) => scheduleFor(tx, account(), scope))).toEqual({ timezone: 'UTC', working_hours: hourWeek(WORKSPACE), holidays: [] });
    expect([await open(scope, at(WORKSPACE)), await open(scope, at(NUMBER)), await open({ kind: 'member', userId: agent }, at(WORKSPACE))]).toEqual([true, false, true]);
  });

  it("never reads or changes another workspace's rows", async () => {
    const bAdmin = pair.b.users.admin.context;
    const teamB = await createTeam(bAdmin, { name: 'B', member_ids: [] });
    const holidayB = await addHoliday(bAdmin, { name: 'B day', date: '2027-06-15', yearly: false });
    await setOverride(bAdmin, { scope: 'team', id: teamB.id, week: hourWeek(TEAM) });
    await setMemberShifts(bAdmin, pair.b.users.agent.userId, { mon: [{ start: '09:00', end: '10:00' }] });
    expect(await open({ kind: 'workspace' }, at(WORKSPACE))).toBe(true);
    expect(await openHour({ kind: 'team', teamId: teamB.id })).toBe(WORKSPACE);
    expect(await open({ kind: 'member', userId: pair.b.users.agent.userId }, at(WORKSPACE))).toBe(true);
    expect(await listHours(admin)).toEqual({ holidays: [], overrides: [], shifts: {} });

    await expect(setOverride(admin, { scope: 'team', id: teamB.id, week: hourWeek(1) })).rejects.toMatchObject({ code: 'not_found', status: 404 });
    await expect(setOverride(admin, { scope: 'team', id: teamB.id, week: null })).rejects.toMatchObject({ code: 'not_found' });
    await expect(setOverride(admin, { scope: 'number', id: pair.b.whatsappConfigId, week: hourWeek(1) })).rejects.toMatchObject({ code: 'not_found' });
    await expect(setMemberShifts(admin, pair.b.users.agent.userId, {})).rejects.toMatchObject({ code: 'unknown_member' });
    await expect(removeHoliday(admin, holidayB.id)).rejects.toMatchObject({ code: 'not_found' });
    const view = await listHours(bAdmin);
    expect(view.holidays).toEqual([holidayB]);
    expect(view.overrides).toEqual([{ scope: 'team', id: teamB.id, week: hourWeek(TEAM) }]);
    expect(Object.keys(view.shifts)).toEqual([pair.b.users.agent.userId]);
  });

  it('lets only admins write the tables; the worker reads', async () => {
    const insert: Record<string, (tx: TenantTransaction) => Promise<number>> = {
      workspace_holidays: (tx) => tx.$executeRaw`INSERT INTO workspace_holidays(account_id,name,holiday_date) VALUES(${account()}::uuid,'X','2027-01-01')`,
      working_hours_overrides: (tx) => tx.$executeRaw`INSERT INTO working_hours_overrides(account_id,scope_type,scope_id,week) VALUES(${account()}::uuid,'team',${randomUUID()}::uuid,'{}')`,
      agent_shifts: (tx) => tx.$executeRaw`INSERT INTO agent_shifts(account_id,user_id,weekday,start_minute,end_minute) VALUES(${account()}::uuid,${agent}::uuid,'mon',0,60)`,
    };
    const as = (context: TenantContext, work: (tx: TenantTransaction) => Promise<number>) => withTenant(context, work, getPrisma());
    for (const table of TABLES) {
      const remove = (tx: TenantTransaction) => tx.$executeRawUnsafe(`DELETE FROM ${table}`);
      const update = (tx: TenantTransaction) => tx.$executeRawUnsafe(`UPDATE ${table} SET account_id=account_id`);
      await expect(as(pair.a.users.agent.context, insert[table]), table).rejects.toThrow(/42501|row-level security/);
      await expect(worker(insert[table]), table).rejects.toThrow(/42501|permission denied/);
      expect(await as(admin, insert[table]), table).toBe(1);
      // Row security hides the rows from an agent's UPDATE and DELETE: nothing changes.
      expect([await as(pair.a.users.agent.context, update), await as(pair.a.users.agent.context, remove)], table).toEqual([0, 0]);
      await expect(worker(update), table).rejects.toThrow(/42501|permission denied/);
      await expect(worker(remove), table).rejects.toThrow(/42501|permission denied/);
      expect(await worker((tx) => tx.$queryRawUnsafe<unknown[]>(`SELECT account_id::text FROM ${table}`)), table).toHaveLength(1);
      expect([await as(admin, update), await as(admin, remove)], table).toEqual([1, 1]);
    }
  });

  it('validates, limits and audits the writes; a deleted team takes its hours along', async () => {
    const team = await createTeam(admin, { name: 'Gone', member_ids: [] });
    await setOverride(admin, { scope: 'team', id: team.id, week: hourWeek(TEAM) });
    await expect(setOverride(admin, { scope: 'team', id: team.id, week: { mon: [] } })).rejects.toMatchObject({ code: 'invalid_week' });
    await deleteTeam(admin, team.id);
    expect(await q('SELECT 1 FROM working_hours_overrides WHERE account_id=$1', [account()])).toHaveLength(0);

    const added = await addHoliday(admin, { name: ' Diwali ', date: '2027-10-29', yearly: false });
    expect(added).toMatchObject({ name: 'Diwali', date: '2027-10-29', yearly: false });
    await expect(addHoliday(admin, { name: 'Again', date: '2027-10-29', yearly: false })).rejects.toMatchObject({ code: 'duplicate_holiday', status: 409 });
    for (const bad of [{ name: ' ', date: '2027-10-30' }, { name: 'X', date: '2027-02-30' }, { name: 'x'.repeat(81), date: '2027-10-30' }])
      await expect(addHoliday(admin, { ...bad, yearly: false })).rejects.toMatchObject({ code: 'invalid_holiday' });
    await q("INSERT INTO workspace_holidays(account_id,name,holiday_date) SELECT $1,'Fill',date '2028-01-01'+n FROM generate_series(1,$2::int) n", [account(), MAX_HOLIDAYS - 1]);
    await expect(addHoliday(admin, { name: 'One more', date: '2029-10-30', yearly: false })).rejects.toMatchObject({ code: 'holiday_limit', status: 409 });
    await removeHoliday(admin, added.id);
    const audit = await q<{ action: string; metadata: unknown }>("SELECT action,metadata FROM audit_logs WHERE account_id=$1 AND resource_id=$2 ORDER BY action", [account(), added.id]);
    expect(audit).toEqual([{ action: 'hours.holiday_added', metadata: { yearly: false } }, { action: 'hours.holiday_removed', metadata: {} }]);
  });

  it('stores the away reply mode, and keeps it when a save leaves it out', async () => {
    const input = { ...(await loadInboxSettings(admin)) };
    expect((await saveInboxSettings(admin, parseInboxSettingsInput({ ...input, away_reply_mode: 'note' }))).away_reply_mode).toBe('note');
    const without: Partial<typeof input> = { ...input };
    delete without.away_reply_mode;
    expect((await saveInboxSettings(admin, parseInboxSettingsInput(without))).away_reply_mode).toBe('note');
  });

  describe('every other reader of the hours follows them, and only while the switch is on', () => {
    const day = (ahead: number) => new Date(Date.now() + ahead * 86_400_000);
    /** Closed now and tomorrow. */
    const weekLater = () => ({ [WEEKDAYS[(day(2).getUTCDay() + 6) % 7]]: [{ start: '09:00', end: '18:00' }] });
    /** Today, and tomorrow for a run over midnight. */
    const holidayNow = async () => {
      for (const ahead of [0, 1]) await addHoliday(admin, { name: `Closed ${ahead}`, date: day(ahead).toISOString().slice(0, 10), yearly: false });
    };
    const numberClosedNow = () => setOverride(admin, { scope: 'number', id: pair.a.whatsappConfigId, week: weekLater() });
    const switchOff = () => { delete process.env.WORKING_HOURS_V2_ENABLED; };
    beforeEach(() => settings({})); // the workspace week alone is always open

    it.each([['a holiday', holidayNow], ['the closed number of the chat', numberClosedNow]])('routing: %s matches an outside-hours rule', async (_name, close) => {
      const rule = await createRoutingRule(admin, { enabled: true, reassign_after_minutes: null, name: 'Outside hours',
        conditions: { within_working_hours: false }, assign_to: { mode: 'member', user_id: agent } });
      const arrive = async () => {
        const c = await chat();
        const [message] = await q<{ id: string }>(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text)
          VALUES($1,$2,'customer','text','hello') RETURNING id::text AS id`, [account(), c.conversationId]);
        return applyInboundLifecycle({ accountId: account(), ...c, messageId: message.id, text: 'hello' });
      };
      try {
        expect(await arrive()).toMatchObject({ routedTo: null, ruleId: null });
        await close();
        expect(await arrive()).toMatchObject({ routedTo: agent, ruleId: rule.id });
        switchOff();
        expect(await arrive()).toMatchObject({ routedTo: null, ruleId: null });
      } finally {
        await deleteRoutingRule(admin, rule.id);
      }
    });

    it.each([['a holiday', holidayNow], ['the closed number of the chat', numberClosedNow]])('flows: %s starts an outside_hours flow', async (_name, close) => {
      const [flow] = await q<{ id: string }>(`INSERT INTO flows(account_id,user_id,name,status,trigger_type,trigger_config,entry_node_id)
        VALUES($1,$2,'Away','active','outside_hours','{}','start') RETURNING id::text AS id`, [account(), pair.a.users.owner.userId]);
      const c = await chat();
      const entry = async () => (await findEntryFlow(databaseAdmin(), account(), c.conversationId, c.contactId,
        { kind: 'text', text: 'hello', meta_message_id: `wamid.${randomUUID()}` }, false, async () => ''))?.flow.id ?? null;
      try {
        expect(await entry()).toBeNull();
        await close();
        expect(await entry()).toBe(flow.id);
        switchOff();
        expect(await entry()).toBeNull();
      } finally {
        await q('DELETE FROM flows WHERE id=$1', [flow.id]);
      }
    });

    it.each([['a holiday', holidayNow], ['the closed number of the chat', numberClosedNow]])('flows: %s is refused by a Date answer that skips closed days', async (_name, close) => {
      const { conversationId } = await chat();
      const run = { id: randomUUID(), account_id: account(), conversation_id: conversationId } as FlowRunRow;
      const node = { node_key: 'ask', node_type: 'collect_input', config: { validation: 'date', date_quick: ['today', 'tomorrow'], date_skip_closed: true } } as unknown as FlowNodeRow;
      const today = async () => (await dateReplyFor(run, node, { kind: 'interactive_reply', reply_id: '__date:today', reply_title: 'Today', meta_message_id: `wamid.${randomUUID()}` }))?.kind;
      expect(await today()).toBe('answer');
      await close();
      expect(await today()).toBe('refused');
      switchOff();
      expect(await today()).toBe('answer');
    });

    it('website chat: away on a holiday', async () => {
      await q(`INSERT INTO account_entitlement_overrides(account_id,features,limits,reason,set_by_email)
        VALUES($1,'{"web_chat":true}'::jsonb,'{}'::jsonb,'hours test','ops@bodhinox.test')`, [account()]);
      const key = `wk_${randomBytes(18).toString('base64url')}`;
      await q("INSERT INTO web_widgets(account_id,name,public_key,allowed_domains) VALUES($1,'Site',$2,'{shop.example.com}')", [account(), key]);
      const away = async () => { clearWidgetGateCache(); return (await widgetGate(key))?.away; };
      expect(await away()).toBe(false);
      await holidayNow();
      expect(await away()).toBe(true);
      switchOff();
      expect(await away()).toBe(false);
    });
  });

  describe('the away reply, once per closed stretch', () => {
    // Open one day a week, tomorrow: now is always inside a closed stretch that began six days ago.
    const tomorrow = () => new Date(Date.now() + 86_400_000);
    const week = () => ({ [WEEKDAYS[(tomorrow().getUTCDay() + 6) % 7]]: [{ start: '09:00', end: '18:00' }] });
    const holidayTomorrow = () => addHoliday(admin, { name: 'Added late', date: tomorrow().toISOString().slice(0, 10), yearly: false });
    const customer = async (existing?: Awaited<ReturnType<typeof chat>>) => {
      const c = existing ?? (await chat());
      return async () => {
        const [message] = await q<{ id: string }>(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text)
          VALUES($1,$2,'customer','text','hello') RETURNING id::text AS id`, [account(), c.conversationId]);
        return { outcome: await sendAwayMessage({ accountId: account(), userId: pair.a.users.owner.userId, ...c, messageId: message.id }), ...c };
      };
    };
    const claims = (id: string) => q<{ window_key: string }>('SELECT window_key FROM away_message_sends WHERE conversation_id=$1', [id]);
    const notes = (id: string) => q<{ body: string }>('SELECT body FROM conversation_notes WHERE conversation_id=$1', [id]);

    it.each([['off', undefined], ['on', 'true']])('switch %s: a first reply on an ordinary WhatsApp chat is sent, a second in the same closed stretch is not', async (_name, value) => {
      if (value) process.env.WORKING_HOURS_V2_ENABLED = value;
      else delete process.env.WORKING_HOURS_V2_ENABLED;
      await settings(week(), { away: true });
      // Another chat's reply in this stretch, and this chat's own from a stretch before, do not count.
      expect((await (await customer())()).outcome).toBe('sent');
      const c = await chat();
      await q("INSERT INTO away_message_sends(account_id,conversation_id,window_key,sent_at) VALUES($1,$2,'open:earlier',now()-interval '8 days')", [account(), c.conversationId]);
      const write = await customer(c);
      expect((await write()).outcome).toBe('sent');
      expect(h.send).toHaveBeenCalledTimes(2);
      expect((await write()).outcome).toBe('already_sent');
      expect(h.send).toHaveBeenCalledTimes(2);
      expect(await claims(c.conversationId)).toHaveLength(2);
    });

    it('sends once, also when a holiday added meanwhile moves the next opening; the next stretch sends again', async () => {
      await settings(week(), { away: true });
      const write = await customer();
      const { outcome, conversationId } = await write();
      expect(outcome).toBe('sent');
      await holidayTomorrow();
      expect((await write()).outcome).toBe('already_sent');
      expect(h.send).toHaveBeenCalledTimes(1);
      expect(await claims(conversationId)).toHaveLength(1);
      // The same claim from before this stretch began no longer counts.
      await q("UPDATE away_message_sends SET sent_at=now()-interval '8 days' WHERE conversation_id=$1", [conversationId]);
      expect((await write()).outcome).toBe('sent');
      expect(h.send).toHaveBeenCalledTimes(2);
    });

    it('counts a claim made before the switch was turned on', async () => {
      await settings(week(), { away: true });
      const write = await customer();
      delete process.env.WORKING_HOURS_V2_ENABLED;
      expect((await write()).outcome).toBe('sent');
      process.env.WORKING_HOURS_V2_ENABLED = 'true';
      await holidayTomorrow();
      expect((await write()).outcome).toBe('already_sent');
      expect(h.send).toHaveBeenCalledTimes(1);
    });

    it('sends no second reply when the switch is turned off after a holiday moved the next opening', async () => {
      await settings(week(), { away: true });
      await holidayTomorrow();
      const write = await customer();
      const { outcome, conversationId } = await write();
      expect(outcome).toBe('sent');
      delete process.env.WORKING_HOURS_V2_ENABLED;
      expect((await write()).outcome).toBe('already_sent');
      expect(h.send).toHaveBeenCalledTimes(1);
      expect(await claims(conversationId)).toHaveLength(1);
    });

    it('note mode writes one private note and sends nothing; switch off sends as today', async () => {
      await settings(week(), { away: true, mode: 'note' });
      const write = await customer();
      const { outcome, conversationId } = await write();
      expect(outcome).toBe('noted');
      expect((await write()).outcome).toBe('already_sent');
      expect(await notes(conversationId)).toEqual([{ body: expect.stringMatching(/not sent to the customer.*Back soon$/) }]);
      expect(await claims(conversationId)).toHaveLength(1);
      expect(h.send).not.toHaveBeenCalled();

      delete process.env.WORKING_HOURS_V2_ENABLED;
      const other = await (await customer())();
      expect(other.outcome).toBe('sent');
      expect(await notes(other.conversationId)).toHaveLength(0);
      expect(h.send).toHaveBeenCalledTimes(1);
    });
  });
});
