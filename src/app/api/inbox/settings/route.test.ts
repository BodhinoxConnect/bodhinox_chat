import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const h = vi.hoisted(() => ({ role: 'admin', load: vi.fn(), save: vi.fn() }));

vi.mock('@/lib/auth/session', () => ({ requireSession: async () => ({ userId: USER, accountId: ACCOUNT, role: h.role, sessionId: 's' }) }));
vi.mock('@/lib/data/server', () => ({
  createClient: async () => ({
    from: () => {
      const b: Record<string, unknown> = {};
      b.select = () => b;
      b.eq = () => b;
      b.maybeSingle = async () => ({ data: { id: ACCOUNT, name: 'Acme' }, error: null });
      return b;
    },
  }),
}));
vi.mock('@/lib/inbox/inbox-settings', async (original) => ({
  ...(await original<typeof import('@/lib/inbox/inbox-settings')>()),
  loadInboxSettings: h.load,
  saveInboxSettings: h.save,
}));

import { GET, PUT } from './route';

const settings = {
  timezone: 'UTC', working_hours: {}, away_message_enabled: false, away_message: null,
  auto_resolve_after_hours: null, sla_first_response_minutes: 30,
};
const resolveOff = { resolve_handback_available: false, resolve_summary_available: false, team_leads_available: false };
const put = (body: unknown) => PUT(new Request('http://x/api/inbox/settings', { method: 'PUT', body: JSON.stringify(body) }));

beforeEach(() => {
  vi.clearAllMocks();
  h.role = 'admin';
  h.load.mockResolvedValue(settings);
  h.save.mockImplementation(async (_tenant: unknown, value: unknown) => value);
});

describe('GET /api/inbox/settings', () => {
  it.each(['viewer', 'agent', 'admin'])('lets a %s read as themselves', async (role) => {
    h.role = role;
    const res = await GET();
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    expect(await res.json()).toEqual({ settings, read_receipts_available: false, message_delete_available: false, workload_routing_available: false, working_hours_v2_available: false, contact_owner_auto_available: false, ...resolveOff });
    expect(h.load).toHaveBeenCalledWith({ accountId: ACCOUNT, userId: USER, role });
  });
});

describe('read receipts (v1.3-q)', () => {
  afterEach(() => vi.unstubAllEnvs());
  const body = { ...settings, send_read_receipts: true };
  it('tells a viewer whether the switch is on', async () => {
    vi.stubEnv('READ_RECEIPTS_ENABLED', 'true');
    h.role = 'viewer';
    expect(await (await GET()).json()).toEqual({ settings, read_receipts_available: true, message_delete_available: false, workload_routing_available: false, working_hours_v2_available: false, contact_owner_auto_available: false, ...resolveOff });
  });
  it('stores the setting for an admin only', async () => {
    vi.stubEnv('READ_RECEIPTS_ENABLED', 'true');
    h.role = 'agent';
    expect((await put(body)).status).toBe(403);
    expect(h.save).not.toHaveBeenCalled();
    h.role = 'admin';
    expect(await (await put(body)).json()).toEqual({ settings: body, read_receipts_available: true, message_delete_available: false, workload_routing_available: false, working_hours_v2_available: false, contact_owner_auto_available: false, ...resolveOff });
    const bad = await put({ ...settings, send_read_receipts: 'yes' });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ code: 'invalid_read_receipts' });
  });
  it('ignores the setting while the switch is off', async () => {
    expect((await put(body)).status).toBe(200);
    expect(h.save).toHaveBeenCalledWith({ accountId: ACCOUNT, userId: USER, role: 'admin' }, settings);
  });
});

describe('messages a customer deletes (left-c)', () => {
  afterEach(() => vi.unstubAllEnvs());
  const body = { ...settings, keep_customer_deleted_messages: true };
  it('stores the setting for an admin only while the switch is on', async () => {
    vi.stubEnv('WHATSAPP_MESSAGE_DELETE_ENABLED', 'true');
    for (const role of ['viewer', 'agent']) {
      h.role = role;
      expect((await put(body)).status).toBe(403);
    }
    expect(h.save).not.toHaveBeenCalled();
    h.role = 'admin';
    expect(await (await put(body)).json()).toEqual({ settings: body, read_receipts_available: false, message_delete_available: true, workload_routing_available: false, working_hours_v2_available: false, contact_owner_auto_available: false, ...resolveOff });
    const bad = await put({ ...settings, keep_customer_deleted_messages: 'yes' });
    expect([bad.status, (await bad.json()).code]).toEqual([400, 'invalid_keep_deleted']);
  });
  it('ignores the setting while the switch is off', async () => {
    expect((await put(body)).status).toBe(200);
    expect(h.save).toHaveBeenCalledWith({ accountId: ACCOUNT, userId: USER, role: 'admin' }, settings);
  });
});

describe('assignment method (ie-c)', () => {
  afterEach(() => vi.unstubAllEnvs());
  const body = { ...settings, auto_assign_method: 'fewest_open' };
  it('ignores the method while the switch is off', async () => {
    const res = await put(body);
    expect(await res.json()).toMatchObject({ workload_routing_available: false, working_hours_v2_available: false, contact_owner_auto_available: false });
    expect(h.save).toHaveBeenCalledWith({ accountId: ACCOUNT, userId: USER, role: 'admin' }, settings);
  });
  it('stores it for an admin only while the switch is on', async () => {
    vi.stubEnv('ROUTING_WORKLOAD_ENABLED', 'true');
    expect(await (await GET()).json()).toMatchObject({ workload_routing_available: true });
    expect(await (await put(body)).json()).toMatchObject({ settings: body, workload_routing_available: true });
    const bad = await put({ ...settings, auto_assign_method: 'x' });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ code: 'invalid_assignment_method' });
    h.save.mockClear();
    h.role = 'agent';
    expect((await put(body)).status).toBe(403);
    expect(h.save).not.toHaveBeenCalled();
  });
});

describe('only their own chats (v3.2-b)', () => {
  afterEach(() => vi.unstubAllEnvs());
  const strict = { ...settings, agent_visibility: 'assigned' };
  it('keeps the stored value while the switch is off, and still saves the two older ones', async () => {
    vi.stubEnv('TEAM_LEADS_ENABLED', '');
    expect(await (await put(strict)).json()).toMatchObject({ team_leads_available: false });
    expect(h.save).toHaveBeenCalledWith({ accountId: ACCOUNT, userId: USER, role: 'admin' }, settings);
    for (const agent_visibility of ['all', 'assigned_or_team'])
      expect(await (await put({ ...settings, agent_visibility })).json()).toMatchObject({ settings: { agent_visibility } });
  });
  it('stores it for an admin only while the switch is on', async () => {
    vi.stubEnv('TEAM_LEADS_ENABLED', 'true');
    expect(await (await GET()).json()).toMatchObject({ team_leads_available: true });
    expect(await (await put(strict)).json()).toMatchObject({ settings: strict, team_leads_available: true });
    expect((await put({ ...settings, agent_visibility: 'mine' })).status).toBe(400);
    h.role = 'agent';
    expect((await put(strict)).status).toBe(403);
  });
});

describe('after a resolve (v3.0-a)', () => {
  afterEach(() => vi.unstubAllEnvs());
  const body = { ...settings, resolve_handback_enabled: false, resolve_summary_enabled: true };
  it('ignores each setting while its own switch is off, and reports both switches', async () => {
    expect(await (await put(body)).json()).toMatchObject({ settings, ...resolveOff });
    expect(h.save).toHaveBeenLastCalledWith({ accountId: ACCOUNT, userId: USER, role: 'admin' }, settings);
    vi.stubEnv('RESOLVE_HANDBACK_ENABLED', 'true');
    await put(body);
    expect(h.save).toHaveBeenLastCalledWith(expect.anything(), { ...settings, resolve_handback_enabled: false });
    expect(await (await GET()).json()).toMatchObject({ resolve_handback_available: true, resolve_summary_available: false });
    vi.stubEnv('RESOLVE_SUMMARY_ENABLED', 'true');
    await put(body);
    expect(h.save).toHaveBeenLastCalledWith(expect.anything(), body);
  });
  it('names a bad value', async () => {
    const bad = await put({ ...settings, resolve_handback_enabled: 'yes' });
    const answer = await bad.json();
    expect([bad.status, answer.code]).toEqual([400, 'invalid_resolve_handback']);
    expect(answer.error).toContain('bot');
  });
});

describe('away reply mode (v3.0-c)', () => {
  afterEach(() => vi.unstubAllEnvs());
  const body = { ...settings, away_reply_mode: 'note' };
  it('drops the mode while the switch is off', async () => {
    expect(await (await put(body)).json()).toMatchObject({ working_hours_v2_available: false, contact_owner_auto_available: false });
    expect(h.save).toHaveBeenCalledWith({ accountId: ACCOUNT, userId: USER, role: 'admin' }, settings);
  });
  it('stores it while the switch is on', async () => {
    vi.stubEnv('WORKING_HOURS_V2_ENABLED', 'true');
    expect(await (await GET()).json()).toMatchObject({ working_hours_v2_available: true });
    expect(await (await put(body)).json()).toMatchObject({ settings: body, working_hours_v2_available: true });
    const bad = await put({ ...settings, away_reply_mode: 'x' });
    expect([bad.status, (await bad.json()).code]).toEqual([400, 'invalid_away_mode']);
  });
});

describe('contact owner (v3.0-d)', () => {
  afterEach(() => vi.unstubAllEnvs());
  const body = { ...settings, auto_contact_owner: true };
  it('ignores the setting while the switch is off', async () => {
    expect(await (await put(body)).json()).toMatchObject({ contact_owner_auto_available: false });
    expect(h.save).toHaveBeenCalledWith({ accountId: ACCOUNT, userId: USER, role: 'admin' }, settings);
  });
  it('stores it for an admin only while the switch is on', async () => {
    vi.stubEnv('CONTACT_OWNER_AUTO_ENABLED', 'true');
    expect(await (await GET()).json()).toMatchObject({ contact_owner_auto_available: true });
    expect(await (await put(body)).json()).toMatchObject({ settings: body, contact_owner_auto_available: true });
    const bad = await put({ ...settings, auto_contact_owner: 'true' });
    expect([bad.status, (await bad.json()).code]).toEqual([400, 'invalid_contact_owner_auto']);
    h.save.mockClear();
    h.role = 'agent';
    expect((await put(body)).status).toBe(403);
    expect(h.save).not.toHaveBeenCalled();
  });
});

describe('PUT /api/inbox/settings', () => {
  it.each(['agent', 'viewer'])('refuses %s', async (role) => {
    h.role = role;
    expect((await put(settings)).status).toBe(403);
    expect(h.save).not.toHaveBeenCalled();
  });
  it('rejects an invalid body with its field code', async () => {
    const res = await put({ ...settings, timezone: 'Nowhere/Land' });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'invalid_timezone' });
    expect(h.save).not.toHaveBeenCalled();
  });
  it('saves the parsed settings as the admin', async () => {
    const res = await put({ ...settings, sla_first_response_minutes: 15 });
    expect(res.status).toBe(200);
    expect(h.save).toHaveBeenCalledWith({ accountId: ACCOUNT, userId: USER, role: 'admin' }, { ...settings, sla_first_response_minutes: 15 });
  });
  it('saves the Instagram away switch only with an away text, and refuses agents', async () => {
    const res = await put({ ...settings, instagram_away_message_enabled: true });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'invalid_away_message' });
    const body = { ...settings, away_message: 'Closed now', instagram_away_message_enabled: true };
    expect((await put(body)).status).toBe(200);
    expect(h.save).toHaveBeenCalledWith({ accountId: ACCOUNT, userId: USER, role: 'admin' }, body);
    h.save.mockClear();
    h.role = 'agent';
    expect((await put(body)).status).toBe(403);
    expect(h.save).not.toHaveBeenCalled();
  });
  it('saves the Stage 5 pause, assignment and visibility settings for admins only', async () => {
    const body = { ...settings, agent_reply_pause_minutes: 180, auto_assign_mode: 'basic', agent_visibility: 'assigned_or_team' };
    expect((await put(body)).status).toBe(200);
    expect(h.save).toHaveBeenCalledWith({ accountId: ACCOUNT, userId: USER, role: 'admin' }, body);
    h.save.mockClear();
    for (const role of ['agent', 'viewer']) {
      h.role = role;
      expect((await put(body)).status).toBe(403);
    }
    expect(h.save).not.toHaveBeenCalled();
  });
  it('saves the handoff reminder for admins only (v1.1-d)', async () => {
    const body = { ...settings, handoff_reminder_minutes: 0 };
    expect((await put(body)).status).toBe(200);
    expect(h.save).toHaveBeenCalledWith({ accountId: ACCOUNT, userId: USER, role: 'admin' }, body);
    h.save.mockClear();
    h.role = 'agent';
    expect((await put({ ...settings, handoff_reminder_minutes: 30 })).status).toBe(403);
    expect(h.save).not.toHaveBeenCalled();
  });
  it.each([
    [{ agent_reply_pause_minutes: 0 }, 'invalid_pause'],
    [{ auto_assign_mode: 'everyone' }, 'invalid_assignment'],
    [{ agent_visibility: 'mine' }, 'invalid_visibility'],
    [{ handoff_reminder_minutes: 1441 }, 'invalid_handoff_reminder'],
    [{ handoff_reminder_minutes: '15' }, 'invalid_handoff_reminder'],
  ])('rejects %j with %s and saves nothing', async (extra, code) => {
    const res = await put({ ...settings, ...extra });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code });
    expect(h.save).not.toHaveBeenCalled();
  });
});
