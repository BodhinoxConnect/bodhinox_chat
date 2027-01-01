import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ instagramFeature: true, webchatFeature: false, messengerFeature: false }));
vi.mock('@/lib/billing/entitlements', () => ({
  getEntitlements: async () => ({ planId: 'p', planName: 'Plan', features: { instagram: h.instagramFeature, web_chat: h.webchatFeature, messenger: h.messengerFeature }, limits: {} }),
}));

import type { TenantTransaction } from '@/lib/db/tenant';
import {
  assertChannelChange,
  ChannelSettingsError,
  effectiveChannels,
  ensureChannelEnabled,
  getWorkspaceChannels,
  parseChannelChanges,
  readChannelFacts,
  setWorkspaceChannels,
  type ChannelFacts,
} from './workspace';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';

const facts = (over: Partial<ChannelFacts> = {}): ChannelFacts => ({
  rows: {},
  connections: { whatsapp: 'none', instagram: 'none' },
  instagramPlatform: true,
  instagramPlan: true,
  ...over,
});

const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    if (error instanceof ChannelSettingsError) return [error.code, error.status, error.channel];
    throw error;
  }
  return null;
};

/** A transaction double that answers the three fact queries and records every statement. */
function fakeTx(state: { rows?: { channel: string; enabled: boolean }[]; wa?: { usable: number; attention: number };
  ig?: { live: number; attention: number }; widgets?: boolean; pages?: boolean } = {}) {
  const calls: { sql: string; values: unknown[] }[] = [];
  const text = (q: { strings?: readonly string[]; sql?: string }) => q.sql ?? (q.strings ?? []).join('?');
  const tx = {
    $queryRaw: vi.fn(async (q: { sql: string; values: unknown[] }) => {
      const sql = text(q);
      calls.push({ sql, values: q.values });
      if (sql.includes('FROM workspace_channels')) return state.rows ?? [];
      if (sql.includes('FROM whatsapp_config')) return [state.wa ?? { usable: 0, attention: 0 }];
      if (sql.includes('FROM instagram_accounts')) return [state.ig ?? { live: 0, attention: 0 }];
      if (sql.includes('FROM web_widgets')) return [{ in_use: state.widgets === true }];
      if (sql.includes('FROM messenger_pages')) return [{ in_use: state.pages === true }];
      throw new Error(`unexpected query ${sql}`);
    }),
    $executeRaw: vi.fn(async (q: { sql: string; values: unknown[] }) => {
      calls.push({ sql: text(q), values: q.values });
      if (text(q).includes('INSERT INTO workspace_channels')) {
        const [, channel, value] = q.values as [string, string, boolean | null];
        // ensureChannelEnabled writes a literal true (its third value is the user).
        const enabled = typeof value === 'boolean' ? value : true;
        state.rows = [...(state.rows ?? []).filter((r) => r.channel !== channel), { channel, enabled }];
      }
      return 1;
    }),
  };
  return { tx: tx as unknown as TenantTransaction, calls };
}

beforeEach(() => {
  h.instagramFeature = true;
  vi.stubEnv('INSTAGRAM_ENABLED', 'true');
});

describe('effective channel state', () => {
  it('keeps an existing workspace on WhatsApp only, exactly as before Stage 1', () => {
    const state = effectiveChannels(facts({ connections: { whatsapp: 'live', instagram: 'none' } }));
    expect(state.enabled).toEqual(['whatsapp']);
    expect(state.chosen).toBe(false);
    expect(state.channels.whatsapp).toMatchObject({ enabled: true, explicit: false, available: true, state: 'live' });
    expect(state.channels.instagram).toMatchObject({ enabled: false, explicit: false, available: true, state: 'off' });
  });

  it('turns Instagram on by default only while an account is connected', () => {
    expect(effectiveChannels(facts({ connections: { whatsapp: 'live', instagram: 'live' } })).enabled).toEqual(['whatsapp', 'instagram']);
    expect(effectiveChannels(facts({ connections: { whatsapp: 'none', instagram: 'attention' } })).channels.instagram.state).toBe('attention');
  });

  it('follows explicit rows over the defaults', () => {
    const state = effectiveChannels(facts({ rows: { whatsapp: false, instagram: true } }));
    expect(state.enabled).toEqual(['instagram']);
    expect(state.chosen).toBe(true);
    expect(state.channels.whatsapp).toMatchObject({ enabled: false, explicit: true, state: 'off' });
    expect(state.channels.instagram).toMatchObject({ enabled: true, explicit: true, state: 'setup' });
  });

  it('marks Instagram unavailable when the platform or the plan is off, whatever the row says', () => {
    const platform = effectiveChannels(facts({ rows: { instagram: true }, instagramPlatform: false }));
    expect(platform.channels.instagram).toMatchObject({ available: false, unavailableReason: 'platform_off', enabled: false, state: 'unavailable' });
    const plan = effectiveChannels(facts({ rows: { instagram: true }, instagramPlan: false, connections: { whatsapp: 'none', instagram: 'live' } }));
    expect(plan.channels.instagram).toMatchObject({ available: false, unavailableReason: 'plan', enabled: false, state: 'unavailable' });
    expect(plan.enabled).toEqual(['whatsapp']);
    // WhatsApp is always available.
    expect(platform.channels.whatsapp).toMatchObject({ available: true, unavailableReason: null });
  });

  it('keeps a connected channel enabled even when its row says off (connected implies enabled)', () => {
    for (const connection of ['live', 'attention'] as const) {
      const state = effectiveChannels(facts({ rows: { whatsapp: false, instagram: false }, connections: { whatsapp: connection, instagram: connection } }));
      expect(state.enabled).toEqual(['whatsapp', 'instagram']);
      expect(state.channels.whatsapp).toMatchObject({ enabled: true, explicit: true, state: connection });
    }
    // An unavailable channel stays unavailable, connected or not.
    expect(effectiveChannels(facts({ rows: { instagram: false }, instagramPlan: false, connections: { whatsapp: 'none', instagram: 'live' } }))
      .channels.instagram).toMatchObject({ enabled: false, state: 'unavailable' });
  });

  it('shows setup, live and attention for an enabled channel', () => {
    for (const [connection, state] of [['none', 'setup'], ['live', 'live'], ['attention', 'attention']] as const)
      expect(effectiveChannels(facts({ connections: { whatsapp: connection, instagram: 'none' } })).channels.whatsapp.state).toBe(state);
  });
});

describe('reading the facts', () => {
  it('maps rows, number health and Instagram account status into connections', async () => {
    const { tx, calls } = fakeTx({ rows: [{ channel: 'instagram', enabled: true }, { channel: 'bogus', enabled: true }],
      wa: { usable: 2, attention: 1 }, ig: { live: 1, attention: 0 } });
    const read = await readChannelFacts(tx, ACCOUNT, { INSTAGRAM_ENABLED: 'true' });
    expect(read).toEqual({ rows: { instagram: true }, connections: { whatsapp: 'attention', instagram: 'live' }, instagramPlatform: true, instagramPlan: true,
      webchatPlan: false, messengerPlan: false });
    // Every fact query is scoped to the workspace and never selects a token.
    for (const call of calls) {
      expect(call.sql).toContain('account_id=');
      expect(call.values).toContain(ACCOUNT);
      expect(call.sql).not.toMatch(/SELECT[^;]*access_token\s*(,|AS|FROM)/i);
    }
    expect((await readChannelFacts(fakeTx({ wa: { usable: 1, attention: 0 } }).tx, ACCOUNT, {})).connections)
      .toEqual({ whatsapp: 'live', instagram: 'none' });
  });

  it('reads the platform flag and plan', async () => {
    h.instagramFeature = false;
    const read = await readChannelFacts(fakeTx().tx, ACCOUNT, {});
    expect(read).toMatchObject({ instagramPlatform: false, instagramPlan: false });
  });
});

describe('channel changes', () => {
  it('parses only { channels: { whatsapp?, instagram? } } with booleans', () => {
    expect(parseChannelChanges({ channels: { whatsapp: true, instagram: false } })).toEqual({ whatsapp: true, instagram: false });
    for (const body of [null, [], {}, { channels: {} }, { channels: { whatsapp: 'yes' } }, { channels: { any: true } },
      { channels: { whatsapp: true }, extra: 1 }, { channels: [] }])
      expect(code(() => parseChannelChanges(body))).toEqual(['invalid_request', 400, undefined]);
  });

  it('refuses Instagram without the plan (402) or the platform (503)', () => {
    expect(code(() => assertChannelChange(facts({ instagramPlan: false }), { instagram: true }))).toEqual(['plan_required', 402, 'instagram']);
    expect(code(() => assertChannelChange(facts({ instagramPlatform: false }), { instagram: true }))).toEqual(['platform_off', 503, 'instagram']);
    // Turning it off is always allowed while it is unavailable and not connected.
    expect(code(() => assertChannelChange(facts({ instagramPlan: false }), { instagram: false }))).toBeNull();
  });

  it('refuses to turn off a connected channel (409) so inbound is never dropped', () => {
    expect(code(() => assertChannelChange(facts({ rows: { instagram: true }, connections: { whatsapp: 'live', instagram: 'none' } }), { whatsapp: false })))
      .toEqual(['channel_connected', 409, 'whatsapp']);
    expect(code(() => assertChannelChange(facts({ connections: { whatsapp: 'live', instagram: 'attention' } }), { instagram: false })))
      .toEqual(['channel_connected', 409, 'instagram']);
  });

  it('keeps at least one channel enabled (409)', () => {
    expect(code(() => assertChannelChange(facts(), { whatsapp: false }))).toEqual(['last_channel', 409, undefined]);
    expect(code(() => assertChannelChange(facts(), { whatsapp: false, instagram: false }))).toEqual(['last_channel', 409, undefined]);
    // Instagram that is enabled but unavailable does not count.
    expect(code(() => assertChannelChange(facts({ rows: { instagram: true }, instagramPlan: false }), { whatsapp: false })))
      .toEqual(['last_channel', 409, undefined]);
    expect(code(() => assertChannelChange(facts(), { whatsapp: false, instagram: true }))).toBeNull();
  });
});

describe('writing channel rows', () => {
  it('locks, writes each named channel, audits only real changes and returns the new state', async () => {
    const { tx, calls } = fakeTx({ rows: [{ channel: 'whatsapp', enabled: true }] });
    const state = await setWorkspaceChannels(tx, { accountId: ACCOUNT, userId: USER }, { whatsapp: true, instagram: true });
    expect(state.enabled).toEqual(['whatsapp', 'instagram']);
    const statements = calls.map((c) => c.sql);
    expect(statements.findIndex((s) => s.includes('pg_advisory_xact_lock'))).toBe(0);
    const inserts = calls.filter((c) => c.sql.includes('INSERT INTO workspace_channels'));
    expect(inserts.map((c) => c.values.slice(0, 3))).toEqual([[ACCOUNT, 'whatsapp', true], [ACCOUNT, 'instagram', true]]);
    for (const insert of inserts) expect(insert.values).toContain(USER);
    const audit = calls.filter((c) => c.sql.includes('INSERT INTO audit_logs'));
    expect(audit).toHaveLength(1);
    expect(audit[0].sql).toContain("'channels.updated'");
    expect(audit[0].values).toContain(JSON.stringify({ instagram: true }));
  });

  it('writes nothing when a rule fails', async () => {
    const { tx, calls } = fakeTx({ wa: { usable: 1, attention: 0 } });
    await expect(setWorkspaceChannels(tx, { accountId: ACCOUNT, userId: USER }, { whatsapp: false })).rejects.toMatchObject({ code: 'channel_connected' });
    expect(calls.some((c) => c.sql.includes('INSERT'))).toBe(false);
  });

  it('skips the audit row when nothing changed', async () => {
    const { tx, calls } = fakeTx({ rows: [{ channel: 'whatsapp', enabled: true }] });
    await setWorkspaceChannels(tx, { accountId: ACCOUNT, userId: USER }, { whatsapp: true });
    expect(calls.some((c) => c.sql.includes('audit_logs'))).toBe(false);
  });

  it('turns a channel on for a connect path without a user', async () => {
    const { tx, calls } = fakeTx({ rows: [{ channel: 'instagram', enabled: false }] });
    await ensureChannelEnabled(tx, ACCOUNT, 'instagram');
    const insert = calls.find((c) => c.sql.includes('INSERT INTO workspace_channels'))!;
    expect(insert.values).toEqual([ACCOUNT, 'instagram', null]);
    expect(insert.sql).toContain('WHERE NOT workspace_channels.enabled');
    expect((await getWorkspaceChannels(tx, ACCOUNT)).channels.instagram.enabled).toBe(true);
  });
});

describe('website chat state (V1.2, WEBCHAT_ENABLED)', () => {
  beforeEach(() => { h.instagramFeature = true; h.webchatFeature = false; });

  it('adds no webchat key while the switch is off: the body is exactly the pre-V1.2 shape', async () => {
    for (const env of [{}, { WEBCHAT_ENABLED: '1' }, { WEBCHAT_ENABLED: 'TRUE' }]) {
      h.webchatFeature = true;
      const state = await getWorkspaceChannels(fakeTx({ wa: { usable: 1, attention: 0 } }).tx, ACCOUNT, env);
      expect(Object.keys(state).sort()).toEqual(['channels', 'chosen', 'enabled']);
      expect(state).toEqual(effectiveChannels(await readChannelFacts(fakeTx({ wa: { usable: 1, attention: 0 } }).tx, ACCOUNT, env)));
    }
  });

  it('adds automationHealth: true only while AI_AUTOMATION_DOCTOR_ENABLED is exactly "true" (v1.5-k)', async () => {
    const off = await getWorkspaceChannels(fakeTx().tx, ACCOUNT, {});
    for (const value of ['1', 'TRUE', ''])
      expect(JSON.stringify(await getWorkspaceChannels(fakeTx().tx, ACCOUNT, { AI_AUTOMATION_DOCTOR_ENABLED: value }))).toBe(JSON.stringify(off));
    expect(await getWorkspaceChannels(fakeTx().tx, ACCOUNT, { AI_AUTOMATION_DOCTOR_ENABLED: 'true' })).toEqual({ ...off, automationHealth: true });
  });

  it('adds crm: true only while a CRM is switched on and set up (v2.1-h)', async () => {
    const off = await getWorkspaceChannels(fakeTx().tx, ACCOUNT, {});
    expect(off).not.toHaveProperty('crm');
    expect(await getWorkspaceChannels(fakeTx().tx, ACCOUNT, { CRM_HUBSPOT_ENABLED: 'true' })).not.toHaveProperty('crm');
    expect(await getWorkspaceChannels(fakeTx().tx, ACCOUNT, { CRM_ZOHO_ENABLED: 'true' })).not.toHaveProperty('crm');
    const on = { CRM_HUBSPOT_ENABLED: 'true', CRM_HUBSPOT_CLIENT_ID: 'id', CRM_HUBSPOT_CLIENT_SECRET: 'test-only', APP_URL: 'https://app.test' };
    expect(await getWorkspaceChannels(fakeTx().tx, ACCOUNT, on)).toEqual({ ...off, crm: true });
  });

  it('adds tasks: true only while TASKS_ON_LEADS_ENABLED is exactly "true" (v1.3-h)', async () => {
    expect(await getWorkspaceChannels(fakeTx().tx, ACCOUNT, { TASKS_ON_LEADS_ENABLED: '1' })).not.toHaveProperty('tasks');
    const on = await getWorkspaceChannels(fakeTx().tx, ACCOUNT, { TASKS_ON_LEADS_ENABLED: 'true' });
    expect(on.tasks).toBe(true);
    expect(on).not.toHaveProperty('webchat');
    expect(await getWorkspaceChannels(fakeTx().tx, ACCOUNT, { TASKS_ON_LEADS_ENABLED: 'true', WEBCHAT_ENABLED: 'true' }))
      .toMatchObject({ tasks: true, webchat: { inUse: false } });
  });

  it('adds paymentEvents: true only while PAYMENT_EVENT_TRIGGERS_ENABLED is exactly "true" (backlog 348)', async () => {
    for (const env of [{}, { PAYMENT_EVENT_TRIGGERS_ENABLED: '1' }])
      expect(await getWorkspaceChannels(fakeTx().tx, ACCOUNT, env)).not.toHaveProperty('paymentEvents');
    expect((await getWorkspaceChannels(fakeTx().tx, ACCOUNT, { PAYMENT_EVENT_TRIGGERS_ENABLED: 'true' })).paymentEvents).toBe(true);
  });

  it('adds instagramOrders: true only while INSTAGRAM_ORDER_FLOWS_ENABLED is exactly "true", with Instagram on (backlog 339)', async () => {
    for (const env of [{}, { INSTAGRAM_ORDER_FLOWS_ENABLED: 'true' }, { INSTAGRAM_ENABLED: 'true', INSTAGRAM_ORDER_FLOWS_ENABLED: '1' }])
      expect(await getWorkspaceChannels(fakeTx().tx, ACCOUNT, env)).not.toHaveProperty('instagramOrders');
    expect((await getWorkspaceChannels(fakeTx().tx, ACCOUNT, { INSTAGRAM_ENABLED: 'true', INSTAGRAM_ORDER_FLOWS_ENABLED: 'true' })).instagramOrders).toBe(true);
  });

  it('adds productCards: true only while PRODUCT_CARDS_ENABLED is exactly "true" (backlog 304)', async () => {
    for (const env of [{}, { PRODUCT_CARDS_ENABLED: '1' }])
      expect(await getWorkspaceChannels(fakeTx().tx, ACCOUNT, env)).not.toHaveProperty('productCards');
    expect((await getWorkspaceChannels(fakeTx().tx, ACCOUNT, { PRODUCT_CARDS_ENABLED: 'true' })).productCards).toBe(true);
  });

  it('adds tickets: true only while CUSTOMER_TICKETS_ENABLED is exactly "true" (v2.2-d)', async () => {
    for (const env of [{}, { CUSTOMER_TICKETS_ENABLED: '1' }])
      expect(await getWorkspaceChannels(fakeTx().tx, ACCOUNT, env)).not.toHaveProperty('tickets');
    const on = await getWorkspaceChannels(fakeTx().tx, ACCOUNT, { CUSTOMER_TICKETS_ENABLED: 'true' });
    expect(on.tickets).toBe(true);
    expect(on).not.toHaveProperty('tasks');
  });

  it('adds salesReports: true only while SALES_REPORTS_ENABLED is exactly "true" (backlog 319)', async () => {
    for (const env of [{}, { SALES_REPORTS_ENABLED: '1' }])
      expect(await getWorkspaceChannels(fakeTx().tx, ACCOUNT, env)).not.toHaveProperty('salesReports');
    expect((await getWorkspaceChannels(fakeTx().tx, ACCOUNT, { SALES_REPORTS_ENABLED: 'true' })).salesReports).toBe(true);
  });

  it('reports availability by plan while the switch is on', async () => {
    const env = { WEBCHAT_ENABLED: 'true' };
    h.webchatFeature = true;
    expect((await getWorkspaceChannels(fakeTx().tx, ACCOUNT, env)).webchat).toEqual({ available: true, unavailableReason: null, inUse: false });
    h.webchatFeature = false;
    const state = await getWorkspaceChannels(fakeTx().tx, ACCOUNT, env);
    expect(state.webchat).toEqual({ available: false, unavailableReason: 'plan', inUse: false });
    // The channel list itself never gains a webchat entry.
    expect(Object.keys(state.channels)).toEqual(['whatsapp', 'instagram']);
  });

  it('v1.2-w3: inUse reflects whether the workspace has (or had) a widget, queried only while on', async () => {
    const env = { WEBCHAT_ENABLED: 'true' };
    h.webchatFeature = true;
    expect((await getWorkspaceChannels(fakeTx({ widgets: true }).tx, ACCOUNT, env)).webchat?.inUse).toBe(true);
    expect((await getWorkspaceChannels(fakeTx({ widgets: false }).tx, ACCOUNT, env)).webchat?.inUse).toBe(false);
    const off = fakeTx({ widgets: true });
    expect((await getWorkspaceChannels(off.tx, ACCOUNT, {})).webchat).toBeUndefined();
    expect(off.calls.some((call) => call.sql.includes('web_widgets'))).toBe(false);
  });
});

describe('chat delete switch (A01 225)', () => {
  it('adds chatDelete only while INBOX_CHAT_DELETE_ENABLED is exactly true', async () => {
    expect(await getWorkspaceChannels(fakeTx().tx, ACCOUNT, {})).not.toHaveProperty('chatDelete');
    expect(await getWorkspaceChannels(fakeTx().tx, ACCOUNT, { INBOX_CHAT_DELETE_ENABLED: '1' })).not.toHaveProperty('chatDelete');
    expect(await getWorkspaceChannels(fakeTx().tx, ACCOUNT, { INBOX_CHAT_DELETE_ENABLED: 'true' })).toMatchObject({ chatDelete: true });
  });
});

describe('hide messages switch (v2.4-j)', () => {
  it('adds hideMessages only while HIDE_MESSAGE_ENABLED is exactly true', async () => {
    expect(await getWorkspaceChannels(fakeTx().tx, ACCOUNT, {})).not.toHaveProperty('hideMessages');
    expect(await getWorkspaceChannels(fakeTx().tx, ACCOUNT, { HIDE_MESSAGE_ENABLED: '1' })).not.toHaveProperty('hideMessages');
    expect(await getWorkspaceChannels(fakeTx().tx, ACCOUNT, { HIDE_MESSAGE_ENABLED: 'true' })).toMatchObject({ hideMessages: true });
  });
});

describe('composer tools switch (A02)', () => {
  it('adds composerTools only while INBOX_COMPOSER_TOOLS_ENABLED is exactly true', async () => {
    for (const value of [undefined, '', '1', 'TRUE', ' true']) {
      expect(await getWorkspaceChannels(fakeTx().tx, ACCOUNT, { INBOX_COMPOSER_TOOLS_ENABLED: value })).not.toHaveProperty('composerTools');
    }
    expect(await getWorkspaceChannels(fakeTx().tx, ACCOUNT, { INBOX_COMPOSER_TOOLS_ENABLED: 'true' })).toMatchObject({ composerTools: true });
  });
});

describe('chat tools switches (A01)', () => {
  it.each([['INBOX_CHAT_TOOLS_ENABLED', 'chatTools'], ['INBOX_FORWARD_ENABLED', 'forwardMessages'], ['INBOX_FIND_TOOLS_ENABLED', 'findTools'], ['INBOX_TEAM_TOOLS_ENABLED', 'teamTools']])('%s alone adds %s, only when exactly true', async (name, key) => {
    for (const env of [{}, { [name]: '1' }, { [name]: 'TRUE' }])
      expect(await getWorkspaceChannels(fakeTx().tx, ACCOUNT, env)).not.toHaveProperty(key);
    const on = await getWorkspaceChannels(fakeTx().tx, ACCOUNT, { [name]: 'true' });
    expect(['chatTools', 'forwardMessages', 'findTools', 'teamTools'].filter((k) => k in on)).toEqual([key]);
  });
});

describe('comment catch-up switch (v2.4-a)', () => {
  it('adds commentCatchup only while IG_COMMENT_CATCHUP_ENABLED and INSTAGRAM_ENABLED are on', async () => {
    expect(await getWorkspaceChannels(fakeTx().tx, ACCOUNT, {})).not.toHaveProperty('commentCatchup');
    expect(await getWorkspaceChannels(fakeTx().tx, ACCOUNT, { IG_COMMENT_CATCHUP_ENABLED: 'true' })).not.toHaveProperty('commentCatchup');
    expect(await getWorkspaceChannels(fakeTx().tx, ACCOUNT, { INSTAGRAM_ENABLED: 'true', IG_COMMENT_CATCHUP_ENABLED: '1' })).not.toHaveProperty('commentCatchup');
    expect(await getWorkspaceChannels(fakeTx().tx, ACCOUNT, { INSTAGRAM_ENABLED: 'true', IG_COMMENT_CATCHUP_ENABLED: 'true' })).toMatchObject({ commentCatchup: true });
  });
});

describe('WhatsApp extras and customer typing switches (A02)', () => {
  it.each([['INBOX_WHATSAPP_EXTRAS_ENABLED', 'whatsappExtras'], ['INBOX_CUSTOMER_TYPING_ENABLED', 'customerTyping']])('%s adds %s only while it is exactly true', async (name, key) => {
    const off = await getWorkspaceChannels(fakeTx().tx, ACCOUNT, {});
    for (const value of ['', '1', 'TRUE', ' true']) expect(await getWorkspaceChannels(fakeTx().tx, ACCOUNT, { [name]: value })).toEqual(off);
    expect(await getWorkspaceChannels(fakeTx().tx, ACCOUNT, { [name]: 'true' })).toEqual({ ...off, [key]: true });
  });
});

describe('Facebook Messenger state (v2.3-f)', () => {
  const on = { MESSENGER_ENABLED: 'true', META_APP_ID: '1', META_APP_SECRET: 'test-only', MESSENGER_LOGIN_CONFIG_ID: '2',
    META_PAGE_WEBHOOK_VERIFY_TOKEN: 'test-only', APP_URL: 'https://app.test' };

  it('adds nothing and reads no Page while the switch is off or the login is not configured', async () => {
    h.messengerFeature = true;
    for (const env of [{}, { ...on, MESSENGER_ENABLED: 'TRUE' }, { ...on, MESSENGER_LOGIN_CONFIG_ID: '' }]) {
      const { tx, calls } = fakeTx({ pages: true });
      expect(await getWorkspaceChannels(tx, ACCOUNT, env)).not.toHaveProperty('messenger');
      expect(calls.some((call) => call.sql.includes('messenger_pages'))).toBe(false);
    }
  });

  it('says whether the plan has it and whether a Page is or was connected, beside website chat', async () => {
    h.messengerFeature = true;
    expect((await getWorkspaceChannels(fakeTx({ pages: true }).tx, ACCOUNT, on)).messenger).toEqual({ available: true, unavailableReason: null, inUse: true });
    expect((await getWorkspaceChannels(fakeTx({ pages: true }).tx, ACCOUNT, { ...on, MESSENGER_HUMAN_AGENT_ENABLED: 'true' })).messenger).toMatchObject({ humanAgent: true });
    // v2.3-g: flows and the AI there, for the browser.
    expect((await getWorkspaceChannels(fakeTx({ pages: true }).tx, ACCOUNT, { ...on, MESSENGER_AUTOMATION_ENABLED: 'true' })).messenger).toMatchObject({ automation: true });
    expect((await getWorkspaceChannels(fakeTx({ pages: true }).tx, ACCOUNT, { ...on, MESSENGER_AUTOMATION_ENABLED: 'TRUE' })).messenger).not.toHaveProperty('automation');
    expect(await getWorkspaceChannels(fakeTx({ pages: true }).tx, ACCOUNT, { ...on, MESSENGER_ENABLED: 'false', MESSENGER_AUTOMATION_ENABLED: 'true' })).not.toHaveProperty('messenger');
    h.messengerFeature = false;
    const state = await getWorkspaceChannels(fakeTx().tx, ACCOUNT, { ...on, WEBCHAT_ENABLED: 'true' });
    expect(state).toMatchObject({ messenger: { available: false, unavailableReason: 'plan', inUse: false }, webchat: { inUse: false } });
    expect(Object.keys(state.channels)).toEqual(['whatsapp', 'instagram']);
  });
});
