import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Channel } from '@/types';

const h = vi.hoisted(() => ({
  enabled: ['whatsapp'] as Channel[],
  messenger: undefined as { available: boolean; automation?: true } | undefined,
  row: null as { channel_scope: string; published_version_id: string | null } | null,
  statements: [] as string[],
}));
vi.mock('@/lib/channels/workspace', () => ({ getWorkspaceChannels: async () => ({ enabled: h.enabled, messenger: h.messenger }) }));

import {
  assertFlowChannelOpen, assertScopeChangeAllowed, FlowChannelError, flowChannelErrorResponse, ownScopeRefusal, scopeChangeAllowed, scopeOpen,
} from './channel-section';
import type { TenantTransaction } from '@/lib/db/tenant';

const text = (sql: { strings: string[] }) => sql.strings.join('?').replace(/\s+/g, ' ');
const tx = {
  $executeRaw: async (sql: { strings: string[] }) => { h.statements.push(text(sql)); return 1; },
  $queryRaw: async (sql: { strings: string[] }) => { h.statements.push(text(sql)); return h.row ? [h.row] : []; },
} as unknown as TenantTransaction;
const FLOW = '11111111-1111-4111-8111-111111111111';

beforeEach(() => {
  h.enabled = ['whatsapp'];
  h.messenger = undefined;
  h.row = { channel_scope: 'whatsapp', published_version_id: null };
  h.statements = [];
});

describe('scopeChangeAllowed', () => {
  it('lets a never-published flow move and fixes a published one', () => {
    expect(scopeChangeAllowed('whatsapp', 'instagram', null)).toBe(true);
    expect(scopeChangeAllowed('whatsapp', 'instagram', 'v1')).toBe(false);
    expect(scopeChangeAllowed('any', 'whatsapp', 'v1')).toBe(false);
    expect(scopeChangeAllowed('whatsapp', 'whatsapp', 'v1')).toBe(true);
    // A row read before Phase 11 is WhatsApp.
    expect(scopeChangeAllowed(undefined, 'whatsapp', 'v1')).toBe(true);
  });

  it('[left-e] never moves a flow into or out of the website chat, published or not', () => {
    expect(scopeChangeAllowed('webchat', 'whatsapp', null)).toBe(false);
    expect(scopeChangeAllowed('instagram', 'webchat', null)).toBe(false);
    expect(scopeChangeAllowed('any', 'webchat', null)).toBe(false);
    expect(scopeChangeAllowed('webchat', 'webchat', 'v1')).toBe(true);
  });
});

describe('scopeOpen', () => {
  it("needs the flow's channel on; a legacy 'any' flow needs one of its two", () => {
    expect(scopeOpen('whatsapp', { enabled: ['whatsapp'] })).toBe(true);
    expect(scopeOpen('instagram', { enabled: ['whatsapp'] })).toBe(false);
    expect(scopeOpen('any', { enabled: ['instagram'] })).toBe(true);
    expect(scopeOpen('any', { enabled: [] })).toBe(false);
    expect(scopeOpen(null, { enabled: ['whatsapp'] })).toBe(true);
  });

  it('[left-e] a website chat flow needs the flows switch and the plan, whatever the other channels are', () => {
    expect(scopeOpen('webchat', { enabled: ['whatsapp', 'instagram'] })).toBe(false);
    expect(scopeOpen('webchat', { enabled: [], webchat: { available: true, unavailableReason: null, inUse: false } })).toBe(false);
    expect(scopeOpen('webchat', { enabled: [], webchat: { available: false, unavailableReason: null, inUse: false, flows: true } })).toBe(false);
    expect(scopeOpen('webchat', { enabled: [], webchat: { available: true, unavailableReason: null, inUse: false, flows: true } })).toBe(true);
    expect(scopeOpen('any', { enabled: [], webchat: { available: true, unavailableReason: null, inUse: false, flows: true } })).toBe(false);
  });
});

describe('[v2.3-g] Messenger', () => {
  it('a flow never moves into or out of it', () => {
    for (const other of ['whatsapp', 'instagram', 'any', 'webchat'] as const) {
      expect(scopeChangeAllowed('messenger', other, null)).toBe(false);
      expect(scopeChangeAllowed(other, 'messenger', null)).toBe(false);
    }
    expect(scopeChangeAllowed('messenger', 'messenger', 'v1')).toBe(true);
  });

  it('a flow goes live only while the switch is on and the plan has Messenger; an old flow on both channels does not count', async () => {
    h.row = { channel_scope: 'messenger', published_version_id: 'v1' };
    h.enabled = ['whatsapp', 'instagram'];
    for (const state of [undefined, { available: true }, { available: false, automation: true as const }]) {
      h.messenger = state;
      await expect(assertFlowChannelOpen(tx, 'account-a', FLOW)).rejects.toMatchObject({ code: 'channel_disabled', channel: 'messenger', status: 409 });
    }
    h.messenger = { available: true, automation: true };
    await expect(assertFlowChannelOpen(tx, 'account-a', FLOW)).resolves.toBeUndefined();
    h.row = { channel_scope: 'any', published_version_id: 'v1' };
    h.enabled = [];
    await expect(assertFlowChannelOpen(tx, 'account-a', FLOW)).rejects.toMatchObject({ code: 'channel_disabled' });
  });

  it('says why none may be made: the switch, then the plan', async () => {
    h.messenger = { available: true, automation: true };
    expect(await ownScopeRefusal(tx, 'account-a', 'messenger')).toBe('off');
    vi.stubEnv('MESSENGER_ENABLED', 'true');
    vi.stubEnv('MESSENGER_AUTOMATION_ENABLED', 'true');
    try {
      expect(await ownScopeRefusal(tx, 'account-a', 'messenger')).toBeNull();
      h.messenger = { available: false, automation: true };
      expect(await ownScopeRefusal(tx, 'account-a', 'messenger')).toBe('unavailable');
      expect(await ownScopeRefusal(tx, 'account-a', 'webchat')).toBe('off');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('assertScopeChangeAllowed', () => {
  it('locks the flow row in the tenant and refuses a published flow with channel_locked', async () => {
    h.row = { channel_scope: 'whatsapp', published_version_id: 'v1' };
    await expect(assertScopeChangeAllowed(tx, 'account-a', FLOW, 'instagram')).rejects.toMatchObject({ code: 'channel_locked', channel: 'whatsapp' });
    expect(h.statements[0]).toContain('FOR UPDATE');
    expect(h.statements[0]).toContain('account_id=?::uuid AND id=?::uuid');
    await expect(assertScopeChangeAllowed(tx, 'account-a', FLOW, 'whatsapp')).resolves.toBeUndefined();
  });

  it('leaves a missing flow to the save, which answers not_found', async () => {
    h.row = null;
    await expect(assertScopeChangeAllowed(tx, 'account-a', FLOW, 'instagram')).resolves.toBeUndefined();
  });
});

describe('assertFlowChannelOpen', () => {
  it('takes the account publish lock before the flow row lock (publishFlow order)', async () => {
    await assertFlowChannelOpen(tx, 'account-a', FLOW);
    expect(h.statements[0]).toContain('pg_advisory_xact_lock');
    expect(h.statements[1]).toContain('FOR UPDATE');
  });

  it('refuses a flow whose channel is off with channel_disabled, and allows it once on', async () => {
    h.row = { channel_scope: 'instagram', published_version_id: null };
    await expect(assertFlowChannelOpen(tx, 'account-a', FLOW)).rejects.toMatchObject({ code: 'channel_disabled', channel: 'instagram', status: 409 });
    h.enabled = ['whatsapp', 'instagram'];
    await expect(assertFlowChannelOpen(tx, 'account-a', FLOW)).resolves.toBeUndefined();
  });

  it("keeps legacy 'any' flows publishable while either channel is on", async () => {
    h.row = { channel_scope: 'any', published_version_id: 'v1' };
    h.enabled = ['whatsapp'];
    await expect(assertFlowChannelOpen(tx, 'account-a', FLOW)).resolves.toBeUndefined();
  });
});

describe('flowChannelErrorResponse', () => {
  it('answers 409 with a fixed, translated message and the code', async () => {
    const locked = flowChannelErrorResponse(new FlowChannelError('channel_locked', 'whatsapp'))!;
    expect(locked.status).toBe(409);
    expect(await locked.json()).toMatchObject({ code: 'channel_locked', channel: 'whatsapp', error: expect.stringMatching(/Duplicate/) });
    const disabled = flowChannelErrorResponse(new FlowChannelError('channel_disabled', 'instagram'))!;
    expect(await disabled.json()).toMatchObject({ code: 'channel_disabled', error: expect.stringContaining('Instagram') });
    expect(flowChannelErrorResponse(new Error('other'))).toBeNull();
  });
});
