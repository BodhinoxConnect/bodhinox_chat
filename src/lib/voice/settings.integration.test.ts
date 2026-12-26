// ca1-e voice settings, agent profiles and lines on PostgreSQL through the real app role: the consent rule in each order, the plan,
// roles, tenancy, and audit rows without text.
import { randomInt, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Three made-up voices and speeds: the real lists stay empty until ca1-c has tested some.
vi.mock('@/lib/voice/config', async (original) => {
  const real = await original<typeof import('@/lib/voice/config')>();
  const voices = [{ name: 'test-hi', language: 'hi-IN' }, { name: 'test-en', language: 'en-IN' }];
  return {
    ...real,
    isListedVoice: (name: string | null, language: string) => name === null || voices.some((v) => v.name === name && v.language === language),
    isListedSpeed: (value: number) => [0.9, 1, 1.1].includes(value),
  };
});

import { PlanLimitError } from '@/lib/billing/entitlements';
import { getWorkspaceChannels } from '@/lib/channels/workspace';
import { disconnectDatabases } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type FixtureRole, type TenantFixture } from '@/test/tenancy/fixtures';
import {
  getVoiceProfile, getVoiceSettings, listVoiceLines, saveVoiceProfile, saveVoiceSettings, updateVoiceLine, type SettingsMember, type VoiceProfile, type VoiceSettingsInput,
} from './settings';
import { getVoiceWords, saveVoiceWords } from './words';

const q = async <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => (await fixtureOwnerPool().query(sql, args)).rows as T[];
const as = (t: TenantFixture, role: FixtureRole = 'admin'): SettingsMember => ({ accountId: t.accountId, userId: t.users[role].userId, role });
const plan = (t: TenantFixture, on: boolean) => q(`INSERT INTO account_entitlement_overrides(account_id, features, limits, reason, set_by_email)
  VALUES ($1, $2::jsonb, '{}', 'voice settings test', 'ops@example.invalid')
  ON CONFLICT (account_id) DO UPDATE SET features = EXCLUDED.features`, [t.accountId, JSON.stringify({ voice_agent: on })]);
const audits = (t: TenantFixture, action: string) => q<{ user_id: string; resource_id: string | null; metadata: Record<string, unknown> }>(
  'SELECT user_id::text AS user_id, resource_id, metadata FROM audit_logs WHERE account_id=$1 AND action=$2 ORDER BY created_at', [t.accountId, action]);
const row = async (t: TenantFixture) => (await q<{ enabled: boolean; recording_mode: string; consent_confirmed_at: Date | null; consent_confirmed_by: string | null }>(
  'SELECT enabled, recording_mode, consent_confirmed_at, consent_confirmed_by::text FROM voice_settings WHERE account_id=$1', [t.accountId]))[0];

const input = (change: Partial<VoiceSettingsInput> = {}): VoiceSettingsInput =>
  ({ enabled: true, recording_mode: 'on', retention_days: 90, default_max_call_seconds: 300, consent_confirmed: false, ...change });
const profile = (change: Partial<VoiceProfile> = {}): VoiceProfile => ({
  enabled: true, language: 'hi-IN', switch_languages: ['en-IN'], voice_name: 'test-hi', speed: 0.9, formality: 'formal', greeting: 'Namaste, main Mira hoon', max_call_seconds: 120, ...change,
});

describe.skipIf(!fixtureDatabaseUrls())('voice settings on PostgreSQL', { timeout: 120_000 }, () => {
  let a: TenantFixture, b: TenantFixture;
  let agentA: string, agentB: string, lineA: string, lineB: string;

  beforeAll(async () => { ({ a, b } = await createTenantPair({ label: 'voicesettings' })); }, 60_000);
  beforeEach(async () => {
    const ids = [[a.accountId, b.accountId]];
    for (const table of ['voice_settings', 'voice_lines', 'voice_agent_profiles', 'ai_agents']) await q(`DELETE FROM ${table} WHERE account_id = ANY($1::uuid[])`, ids);
    await q("DELETE FROM audit_logs WHERE account_id = ANY($1::uuid[]) AND action LIKE 'voice.%'", ids);
    await q("DELETE FROM role_permission_restrictions WHERE account_id = ANY($1::uuid[])", ids);
    const make = async (t: TenantFixture) => {
      await plan(t, true);
      const [{ id: agent }] = await q<{ id: string }>("INSERT INTO ai_agents(account_id, name, enabled, is_default) VALUES($1, 'Mira', true, true) RETURNING id::text", [t.accountId]);
      const [{ id: line }] = await q<{ id: string }>(`INSERT INTO voice_lines(account_id, label, phone_number, sip_trunk_id, status, agent_id)
        VALUES($1, 'Front desk', $2, $3, 'active', $4) RETURNING id::text`, [t.accountId, `9${randomInt(10 ** 11, 10 ** 12)}`, `ST_${randomUUID()}`, agent]);
      return { agent, line };
    };
    ({ agent: agentA, line: lineA } = await make(a));
    ({ agent: agentB, line: lineB } = await make(b));
  });
  afterAll(async () => {
    if (a) await cleanupTenants([a.accountId, b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  });

  describe('names to hear and say (ca2-d)', () => {
    const words = [{ word: 'Asha Traders', say: { 'hi-IN': 'आशा ट्रेडर्स', 'te-IN': 'ఆశా ట్రేడర్స్' } }, { word: 'Mira', say: {} }];
    const settingsRows = async (t: TenantFixture) => (await q<{ n: number }>('SELECT count(*)::int AS n FROM voice_settings WHERE account_id=$1', [t.accountId]))[0].n;

    /** As a screen that has just read the list. */
    const save = async (ctx: Parameters<typeof saveVoiceWords>[0], list: typeof words) => saveVoiceWords(ctx, list, (await getVoiceWords(ctx)).version);

    it('are read back as saved, never those of another workspace, and the audit row holds only their number', async () => {
      for (const t of [a, b]) await saveVoiceSettings(as(t), input({ enabled: false }));
      expect((await getVoiceWords(as(a))).words).toEqual([]);
      const saved = await save(as(a), words);
      expect(saved).toEqual({ words, version: expect.stringMatching(/^[0-9a-f]{16}$/) });
      // The version of the reply is of what is stored, so the next save may use it.
      expect(await getVoiceWords(as(a))).toEqual(saved);
      expect((await getVoiceWords(as(a))).words).toEqual(words);
      expect((await getVoiceWords(as(b))).words).toEqual([]);
      expect(await audits(a, 'voice.words.updated')).toEqual([{ user_id: a.users.admin.userId, resource_id: null, metadata: { entries: 2 } }]);
      expect(await audits(b, 'voice.words.updated')).toEqual([]);
      // The other settings stay, and saving those keeps the names.
      await saveVoiceSettings(as(a), input({ enabled: false, retention_days: 30 }));
      expect((await getVoiceWords(as(a))).words).toEqual(words);
      expect((await getVoiceSettings(as(a))).settings).not.toHaveProperty('words');
      await save(as(a), []);
      expect((await getVoiceWords(as(a))).words).toEqual([]);
    });

    it('need settings first and make no row, need the plan, and a refusal writes no audit row', async () => {
      expect(await save(as(a), words)).toBeNull();
      expect(await settingsRows(a)).toBe(0);
      expect((await getVoiceWords(as(a))).words).toEqual([]);
      await saveVoiceSettings(as(a), input({ enabled: false }));
      await plan(a, false);
      await expect(save(as(a), words)).rejects.toBeInstanceOf(PlanLimitError);
      expect((await getVoiceWords(as(a))).words).toEqual([]);
      expect(await audits(a, 'voice.words.updated')).toEqual([]);
    });

    it('are not written by an agent or a viewer, nor in another workspace, also straight at the database', async () => {
      for (const t of [a, b]) await saveVoiceSettings(as(t), input({ enabled: false }));
      for (const role of ['agent', 'viewer'] as const) expect(await save(as(a, role), words)).toBeNull();
      const taken = await withTenant(as(a), (tx) => tx.$executeRaw`UPDATE voice_settings SET words = '[{"word":"x","say":{}}]' WHERE account_id = ${b.accountId}::uuid`);
      expect(taken).toBe(0);
      for (const t of [a, b]) expect((await getVoiceWords(as(t))).words).toEqual([]);
    });

    it('stay a list of at most 32 KB, and a broken entry is left out alone', async () => {
      await saveVoiceSettings(as(a), input({ enabled: false }));
      const store = (value: string) => q('UPDATE voice_settings SET words = $2::jsonb WHERE account_id = $1', [a.accountId, value]);
      for (const value of ['{}', 'null', '"x"', JSON.stringify(['x'.repeat(33_000)])]) await expect(store(value), value.slice(0, 9)).rejects.toMatchObject({ code: '23514' });
      await store(JSON.stringify([5, { word: 'AI', say: {} }, words[0]]));
      expect((await getVoiceWords(as(a))).words).toEqual([words[0]]);
    });

    it('go with the workspace', async () => {
      const { a: gone, b: other } = await createTenantPair({ label: 'voicewords' });
      await plan(gone, true);
      await saveVoiceSettings(as(gone), input({ enabled: false }));
      await save(as(gone), words);
      expect(await settingsRows(gone)).toBe(1);
      await cleanupTenants([gone.accountId, other.accountId]);
      expect(await settingsRows(gone)).toBe(0);
    });

    it('are not overwritten unseen (ca2-e): of two saves of one version, also at once, one wins, and a hidden entry counts', async () => {
      await saveVoiceSettings(as(a), input({ enabled: false }));
      const { version } = await getVoiceWords(as(a));
      const both = await Promise.allSettled([words, [words[1]]].map((list) => saveVoiceWords(as(a), list, version)));
      expect(both.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(both.find((r) => r.status === 'rejected')).toMatchObject({ reason: { code: 'changed_elsewhere', status: 409 } });
      const now = await getVoiceWords(as(a));
      expect(now).toEqual((both.find((r) => r.status === 'fulfilled') as PromiseFulfilledResult<unknown>).value);
      await expect(saveVoiceWords(as(a), [], version)).rejects.toMatchObject({ code: 'changed_elsewhere' });
      expect(await getVoiceWords(as(a))).toEqual(now);
      expect(await audits(a, 'voice.words.updated')).toHaveLength(1);
      // Saving the other settings does not change it; an entry the screen leaves out does.
      await saveVoiceSettings(as(a), input({ enabled: false, retention_days: 30 }));
      expect((await getVoiceWords(as(a))).version).toBe(now.version);
      await q("UPDATE voice_settings SET words = words || '[5]'::jsonb WHERE account_id = $1", [a.accountId]);
      const hidden = await getVoiceWords(as(a));
      expect([hidden.words, hidden.version === now.version]).toEqual([now.words, false]);
    });
  });

  describe('workspace settings', () => {
    it('reads no row as off with the defaults, and stores nothing by reading', async () => {
      expect(await getVoiceSettings(as(a))).toMatchObject({
        plan: true, settings: { enabled: false, recording_mode: 'on', retention_days: 90, default_max_call_seconds: 300, consent_confirmed_at: null, consent_confirmed_by_name: null },
      });
      expect(await row(a)).toBeUndefined();
    });

    it('refuses voice with recording until somebody confirms, and leaves nothing behind', async () => {
      await expect(saveVoiceSettings(as(a), input())).rejects.toMatchObject({ code: 'consent_required', status: 400 });
      expect(await row(a)).toBeUndefined();
      expect(await audits(a, 'voice.settings.updated')).toEqual([]);
      const saved = await saveVoiceSettings(as(a), input({ consent_confirmed: true }));
      expect(saved.settings.enabled).toBe(true);
      expect(Date.now() - Date.parse(saved.settings.consent_confirmed_at!)).toBeLessThan(60_000);
      expect(await row(a)).toMatchObject({ enabled: true, consent_confirmed_by: a.users.admin.userId });
    });

    it('needs no confirmation without recording or with voice off, and never stores one that was not asked for', async () => {
      await saveVoiceSettings(as(a), input({ recording_mode: 'off', consent_confirmed: true }));
      expect(await row(a)).toMatchObject({ enabled: true, recording_mode: 'off', consent_confirmed_at: null });
      await saveVoiceSettings(as(a), input({ enabled: false, consent_confirmed: true }));
      expect(await row(a)).toMatchObject({ enabled: false, recording_mode: 'on', consent_confirmed_at: null });
    });

    it('keeps the first confirmation over later saves and over voice being off for a while', async () => {
      await saveVoiceSettings(as(a), input({ consent_confirmed: true }));
      const first = (await row(a)).consent_confirmed_at;
      await saveVoiceSettings(as(a, 'owner'), input({ retention_days: 30, consent_confirmed: true }));
      await saveVoiceSettings(as(a), input({ enabled: false }));
      await saveVoiceSettings(as(a), input());
      expect(await row(a)).toMatchObject({ enabled: true, consent_confirmed_at: first, consent_confirmed_by: a.users.admin.userId });
    });

    it('asks again when recording is turned back on, also when voice was off at that moment', async () => {
      await saveVoiceSettings(as(a), input({ consent_confirmed: true }));
      await saveVoiceSettings(as(a), input({ recording_mode: 'off' }));
      await expect(saveVoiceSettings(as(a), input())).rejects.toMatchObject({ code: 'consent_required' });
      await saveVoiceSettings(as(a), input({ enabled: false }));
      await expect(saveVoiceSettings(as(a), input())).rejects.toMatchObject({ code: 'consent_required' });
      await saveVoiceSettings(as(a, 'owner'), input({ consent_confirmed: true }));
      expect(await row(a)).toMatchObject({ enabled: true, consent_confirmed_by: a.users.owner.userId });
    });

    it('turns voice on only with the plan feature, and off without it', async () => {
      await plan(a, false);
      await expect(saveVoiceSettings(as(a), input({ consent_confirmed: true }))).rejects.toBeInstanceOf(PlanLimitError);
      await plan(a, true);
      await saveVoiceSettings(as(a), input({ consent_confirmed: true }));
      await plan(a, false);
      const off = await saveVoiceSettings(as(a), input({ enabled: false }));
      expect([off.settings.enabled, off.plan]).toEqual([false, false]);
      await expect(saveVoiceSettings(as(a), input())).rejects.toBeInstanceOf(PlanLimitError);
    });

    it('stores nothing for a workspace without the plan and without old voice data, so its screens stay hidden', async () => {
      await plan(a, false);
      await expect(saveVoiceSettings(as(a), input({ enabled: false }))).rejects.toBeInstanceOf(PlanLimitError);
      expect(await row(a)).toBeUndefined();
      expect(await audits(a, 'voice.settings.updated')).toEqual([]);
      const voice = async () => (await withTenant(as(a), (tx) => getWorkspaceChannels(tx, a.accountId, { VOICE_AGENT_ENABLED: 'true' }))).voice;
      expect(await voice()).toBeUndefined();
      // Old calls: the keeping time can still be changed. Another workspace's calls count for nothing.
      const call = (t: TenantFixture) => q("INSERT INTO voice_calls(account_id, channel, direction, status, livekit_call_id, max_call_seconds, ended_at) VALUES($1, 'pstn', 'inbound', 'missed', $2, 300, now())", [t.accountId, `SCL_${randomUUID()}`]);
      try {
        await call(b);
        await expect(saveVoiceSettings(as(a), input({ enabled: false }))).rejects.toBeInstanceOf(PlanLimitError);
        await call(a);
        expect((await saveVoiceSettings(as(a), input({ enabled: false, retention_days: 7 }))).settings.retention_days).toBe(7);
      } finally {
        await q('DELETE FROM voice_calls WHERE account_id = ANY($1::uuid[])', [[a.accountId, b.accountId]]);
      }
    });

    it('writes one audit row with the values and the flag', async () => {
      await saveVoiceSettings(as(a), input({ retention_days: 30, consent_confirmed: true }));
      expect(await audits(a, 'voice.settings.updated')).toEqual([{ user_id: a.users.admin.userId, resource_id: null,
        metadata: { enabled: true, recording_mode: 'on', retention_days: 30, default_max_call_seconds: 300, consent_confirmed: true } }]);
    });

    it('lets two first saves follow each other', async () => {
      await Promise.all([saveVoiceSettings(as(a), input({ consent_confirmed: true })), saveVoiceSettings(as(a, 'owner'), input({ consent_confirmed: true }))]);
      expect(await row(a)).toMatchObject({ enabled: true });
      expect(await audits(a, 'voice.settings.updated')).toHaveLength(2);
    });

    it('is refused by the database for an agent and a viewer, and never touches another workspace', async () => {
      await saveVoiceSettings(as(a), input({ consent_confirmed: true }));
      for (const role of ['agent', 'viewer'] as const) await expect(saveVoiceSettings(as(a, role), input({ enabled: false }))).rejects.toThrow();
      expect(await row(a)).toMatchObject({ enabled: true });
      expect((await getVoiceSettings(as(b))).settings.enabled).toBe(false);
      expect(await row(b)).toBeUndefined();
    });
  });

  describe('agent profiles', () => {
    it('reads no row as off, and says whether voice, a line and the right to change it are there', async () => {
      const page = await getVoiceProfile(as(a), agentA);
      expect(page).toMatchObject({ profile: { enabled: false, language: 'en-IN', voice_name: null, speed: 1, greeting: null }, can_edit: true, has_line: true, workspace: { enabled: false } });
      expect((await getVoiceProfile(as(a, 'agent'), agentA)).can_edit).toBe(false);
      await q("INSERT INTO role_permission_restrictions(account_id, role, permission) VALUES($1, 'admin', 'voice.settings')", [a.accountId]);
      expect((await getVoiceProfile(as(a), agentA)).can_edit).toBe(false);
      await q('UPDATE voice_lines SET deleted_at = now() WHERE id = $1', [lineA]);
      expect((await getVoiceProfile(as(a), agentA)).has_line).toBe(false);
    });

    it('gives the first sentence with the workspace name in each language, and the recording notice only when calls are recorded', async () => {
      const [{ name }] = await q<{ name: string }>('SELECT name FROM accounts WHERE id=$1', [a.accountId]);
      const { openers } = await getVoiceProfile(as(a), agentA);
      for (const text of Object.values(openers)) expect(text).toContain(name);
      await saveVoiceSettings(as(a), input({ recording_mode: 'off' }));
      expect((await getVoiceProfile(as(a), agentA)).openers['en-IN'].length).toBeLessThan(openers['en-IN'].length);
    });

    it('saves and reads every field back, and the audit row names the changed fields without the greeting', async () => {
      expect((await saveVoiceProfile(as(a), agentA, profile())).profile).toEqual(profile());
      await saveVoiceProfile(as(a), agentA, profile({ greeting: 'Hello from Mira', speed: 1.1 }));
      const rows = await audits(a, 'voice.profile.updated');
      expect(rows.map((r) => [r.resource_id, r.metadata.fields])).toEqual([
        [agentA, ['enabled', 'language', 'switch_languages', 'voice_name', 'speed', 'formality', 'greeting', 'max_call_seconds']], [agentA, ['speed', 'greeting']],
      ]);
      expect(JSON.stringify(rows)).not.toMatch(/Mira|Namaste/);
    });

    it('refuses an unknown voice, a voice of another language and an unlisted speed', async () => {
      for (const change of [{ voice_name: 'nobody' }, { voice_name: 'test-en' }, { language: 'te-IN' as const, switch_languages: [] }])
        await expect(saveVoiceProfile(as(a), agentA, profile(change))).rejects.toMatchObject({ code: 'invalid_voice', status: 400 });
      await expect(saveVoiceProfile(as(a), agentA, profile({ speed: 1.5 }))).rejects.toMatchObject({ code: 'invalid_speed', status: 400 });
      expect(await q('SELECT 1 FROM voice_agent_profiles WHERE account_id=$1', [a.accountId])).toEqual([]);
    });

    it('shows the default for a stored voice, speed or language that has left the lists', async () => {
      await q(`INSERT INTO voice_agent_profiles(account_id, agent_id, enabled, language, switch_languages, voice_name, speed)
        VALUES($1, $2, true, 'ta-IN', '{ta-IN,en-IN,hi-IN}', 'gone', 1.75)`, [a.accountId, agentA]);
      expect((await getVoiceProfile(as(a), agentA)).profile).toMatchObject({ enabled: true, language: 'en-IN', switch_languages: ['hi-IN'], voice_name: null, speed: 1 });
    });

    it('needs the plan and an admin, and gives 404 for an agent of another workspace', async () => {
      await expect(getVoiceProfile(as(a), agentB)).rejects.toMatchObject({ code: 'not_found', status: 404 });
      await expect(saveVoiceProfile(as(a), agentB, profile())).rejects.toMatchObject({ code: 'not_found' });
      await expect(saveVoiceProfile(as(a), randomUUID(), profile())).rejects.toMatchObject({ code: 'not_found' });
      await expect(saveVoiceProfile(as(a, 'agent'), agentA, profile())).rejects.toThrow();
      await plan(a, false);
      await expect(saveVoiceProfile(as(a), agentA, profile())).rejects.toBeInstanceOf(PlanLimitError);
      expect(await q('SELECT 1 FROM voice_agent_profiles WHERE account_id = ANY($1::uuid[])', [[a.accountId, b.accountId]])).toEqual([]);
    });
  });

  describe('lines', () => {
    it('lists only live lines of this workspace, without the trunk, and says whether the agent answers', async () => {
      const before = await listVoiceLines(as(a));
      expect(before.lines).toEqual([expect.objectContaining({ id: lineA, label: 'Front desk', status: 'active', agent: { id: agentA, name: 'Mira' }, agent_answers: false })]);
      expect(before.agents).toEqual([{ id: agentA, name: 'Mira' }]);
      expect(JSON.stringify(before)).not.toMatch(/ST_|trunk/);
      await saveVoiceProfile(as(a), agentA, profile());
      expect((await listVoiceLines(as(a))).lines[0].agent_answers).toBe(true);
      await q('UPDATE ai_agents SET enabled = false WHERE id = $1', [agentA]);
      expect((await listVoiceLines(as(a))).lines[0].agent_answers).toBe(false);
      await q('UPDATE voice_lines SET deleted_at = now() WHERE id = $1', [lineA]);
      expect((await listVoiceLines(as(a))).lines).toEqual([]);
    });

    it('changes the label and the agent and nothing else; the audit row holds no label', async () => {
      const [stored] = await q('SELECT phone_number, sip_trunk_id, status FROM voice_lines WHERE id=$1', [lineA]);
      expect(await updateVoiceLine(as(a), lineA, { label: 'Shop' })).toMatchObject({ label: 'Shop', agent: { id: agentA } });
      expect(await updateVoiceLine(as(a), lineA, { agent_id: null })).toMatchObject({ label: 'Shop', agent: null, agent_answers: false });
      expect((await q('SELECT phone_number, sip_trunk_id, status FROM voice_lines WHERE id=$1', [lineA]))[0]).toEqual(stored);
      expect((await audits(a, 'voice.line.updated')).map((r) => [r.resource_id, r.metadata])).toEqual([
        [lineA, { fields: ['label'], agent_id: agentA }], [lineA, { fields: ['agent_id'], agent_id: null }]]);
    });

    it('gives 404 for a line or an agent of another workspace and for a removed line, and refuses an agent', async () => {
      await expect(updateVoiceLine(as(a), lineB, { label: 'Mine' })).rejects.toMatchObject({ code: 'not_found', status: 404 });
      await expect(updateVoiceLine(as(a), lineA, { agent_id: agentB })).rejects.toMatchObject({ code: 'not_found' });
      await expect(updateVoiceLine(as(a, 'agent'), lineA, { label: 'Mine' })).rejects.toThrow();
      await q('UPDATE voice_lines SET deleted_at = now() WHERE id = $1', [lineA]);
      await expect(updateVoiceLine(as(a), lineA, { label: 'Gone' })).rejects.toMatchObject({ code: 'not_found' });
      expect(await q('SELECT label, agent_id::text FROM voice_lines WHERE id = ANY($1::uuid[]) ORDER BY agent_id = $2 DESC', [[lineA, lineB], agentA]))
        .toEqual([{ label: 'Front desk', agent_id: agentA }, { label: 'Front desk', agent_id: agentB }]);
    });
  });
});
