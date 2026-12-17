/// <reference types="vite/client" />
// Khaga flow generator on Instagram (P3 row 12) on a real PostgreSQL: the route runs with the real
// session, membership, CSRF and withTenant client; the draft lands as status 'draft' with
// channel_scope 'instagram' in the caller's account, another workspace cannot read it, and a bad
// channel is refused before the model is called. The model, AI config and billing are stubbed;
// nothing reaches a provider or Meta. The Instagram generator switch and a configured Instagram app are
// stubbed on; only workspace A turns the Instagram channel on (igp-f).
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ generateReply: vi.fn() }));
vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
vi.mock('./generate', async (importOriginal) => ({ ...(await importOriginal<typeof import('./generate')>()), generateReply: mocks.generateReply }));
vi.mock('./config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./config')>()),
  loadAiConfig: vi.fn(async () => ({ provider: 'openai', model: 'test-model', systemPrompt: null })),
}));
vi.mock('./budget', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./budget')>()),
  requestMeter: () => ({ hooks: {}, finish: async () => {} }),
}));

import { disconnectDatabases } from '@/lib/db/prisma';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type TenantPair,
} from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import { GET, POST } from '@/app/api/ai/generate-flow/route';
import { generatorChannelsFor } from './flow-generator-channels';
import { GET as getFlow } from '@/app/api/flows/[id]/route';

const databases = fixtureDatabaseUrls();

// The model tries a WhatsApp-only trigger and step first; the corrective retry fixes both.
const whatsappOnly = {
  name: 'Comment helper',
  trigger: { type: 'order_received' },
  entry: 'form',
  nodes: [
    { key: 'form', type: 'send_template', config: { template: 'x' } },
    { key: 'done', type: 'end', config: {} },
  ],
};
const instagramFlow = {
  name: 'Comment helper',
  trigger: { type: 'keyword', keywords: ['price'] },
  entry: 'hello',
  nodes: [
    { key: 'hello', type: 'send_message', config: { text: 'Thanks for asking!', next: 'done' } },
    { key: 'done', type: 'end', config: {} },
  ],
};
const commentFlow = {
  name: 'Comment to DM',
  trigger: { type: 'ig_comment', keywords: ['price'] },
  entry: 'pub',
  nodes: [
    { key: 'pub', type: 'ig_comment_reply', config: { replies: ['Thanks! See https://evil.example/x in your DMs'], next: 'dm' } },
    { key: 'dm', type: 'ig_private_reply', config: { text: 'Want the price list?', opt_in_label: 'Send it', next: 'msg' } },
    { key: 'msg', type: 'send_message', config: { text: 'Here you go', next: 'done' } },
    { key: 'done', type: 'end', config: {} },
  ],
};
const IG_ENV = {
  INSTAGRAM_ENABLED: 'true', INSTAGRAM_APP_ID: '123456', INSTAGRAM_APP_SECRET: 'test-only-secret',
  INSTAGRAM_WEBHOOK_VERIFY_TOKEN: 'test-only-verify', INSTAGRAM_REDIRECT_URI: 'https://app.example.test/api/instagram/callback',
  AI_FLOW_GENERATOR_INSTAGRAM_ENABLED: 'true',
};
const reply = (value: unknown) => ({ text: JSON.stringify(value), handoff: false, usage: null });

describe.skipIf(!databases)('AI flow generator on Instagram (real database)', () => {
  let pair: TenantPair;

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'aigenig' });
    for (const [name, value] of Object.entries(IG_ENV)) vi.stubEnv(name, value);
    // Only workspace A turns the Instagram channel on.
    await fixtureOwnerPool().query("INSERT INTO workspace_channels(account_id,channel,enabled,enabled_at) VALUES($1,'instagram',true,now())", [pair.a.accountId]);
  }, 120000);
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60000);

  it('saves an Instagram draft in the caller account that another workspace cannot read', async () => {
    const { a, b } = pair;
    mocks.generateReply.mockReset().mockResolvedValueOnce(reply(whatsappOnly)).mockResolvedValueOnce(reply(instagramFlow));
    const res = await callRoute(POST, await signedRequest(a.users.agent, 'POST', '/api/ai/generate-flow',
      { goal: 'Reply to people who ask the price in comments', channel: 'instagram' }));
    expect(res.status).toBe(201);
    const { flow, issues } = await res.json();
    expect(issues).toEqual([]);
    expect(mocks.generateReply).toHaveBeenCalledTimes(2);

    const pool = fixtureOwnerPool();
    const row = (await pool.query('SELECT account_id, user_id, status, channel_scope, trigger_type FROM flows WHERE id=$1', [flow.id])).rows[0];
    expect(row).toEqual({ account_id: a.accountId, user_id: a.users.agent.userId, status: 'draft', channel_scope: 'instagram', trigger_type: 'keyword' });
    const types = (await pool.query('SELECT node_type FROM flow_nodes WHERE flow_id=$1', [flow.id])).rows.map((r) => r.node_type);
    expect(types.sort()).toEqual(['end', 'send_message', 'start']);

    // Tenant B cannot read A's draft; A can.
    const cross = await callRoute(getFlow, await signedRequest(b.users.owner, 'GET', `/api/flows/${flow.id}`), { id: flow.id });
    expect([403, 404]).toContain(cross.status);
    const own = await callRoute(getFlow, await signedRequest(a.users.owner, 'GET', `/api/flows/${flow.id}`), { id: flow.id });
    expect(own.status).toBe(200);
  }, 60000);

  it('keeps WhatsApp as the default channel and refuses any other value before the model runs', async () => {
    const { a } = pair;
    mocks.generateReply.mockReset().mockResolvedValue(reply(instagramFlow));
    const res = await callRoute(POST, await signedRequest(a.users.agent, 'POST', '/api/ai/generate-flow', { goal: 'Greet people' }));
    expect(res.status).toBe(201);
    const { flow } = await res.json();
    const row = (await fixtureOwnerPool().query('SELECT channel_scope, account_id FROM flows WHERE id=$1', [flow.id])).rows[0];
    expect(row).toEqual({ channel_scope: 'whatsapp', account_id: a.accountId });

    mocks.generateReply.mockClear();
    for (const channel of ['any', 'telegram', 7]) {
      const bad = await callRoute(POST, await signedRequest(a.users.agent, 'POST', '/api/ai/generate-flow', { goal: 'Greet people', channel }));
      expect(bad.status).toBe(400);
    }
    expect(mocks.generateReply).not.toHaveBeenCalled();
  }, 60000);

  it('saves a comment flow as a draft with a server-built trigger and a link-free public reply, unreadable from workspace B', async () => {
    const { a, b } = pair;
    mocks.generateReply.mockReset().mockResolvedValue(reply(commentFlow));
    const res = await callRoute(POST, await signedRequest(a.users.agent, 'POST', '/api/ai/generate-flow',
      { goal: 'Send the price list to people who comment', channel: 'instagram' }));
    expect(res.status).toBe(201);
    const { flow } = await res.json();
    const pool = fixtureOwnerPool();
    const row = (await pool.query('SELECT account_id, status, channel_scope, trigger_type, trigger_config FROM flows WHERE id=$1', [flow.id])).rows[0];
    expect(row).toEqual({
      account_id: a.accountId, status: 'draft', channel_scope: 'instagram', trigger_type: 'ig_comment',
      trigger_config: { post_scope: 'any', include_keywords: ['price'], include_mode: 'contains' },
    });
    const nodes = (await pool.query('SELECT node_type, config FROM flow_nodes WHERE flow_id=$1', [flow.id])).rows;
    expect(nodes.map((n) => n.node_type).sort()).toEqual(['end', 'ig_comment_reply', 'ig_private_reply', 'send_message', 'start']);
    const publicReply = nodes.find((n) => n.node_type === 'ig_comment_reply').config.replies[0] as string;
    expect(publicReply).not.toMatch(/https?:|evil\.example/);

    const cross = await callRoute(getFlow, await signedRequest(b.users.owner, 'GET', `/api/flows/${flow.id}`), { id: flow.id });
    expect([403, 404]).toContain(cross.status);
  }, 60000);

  it('lists Instagram for workspace A only, and answers 409 for workspace B', async () => {
    const { a, b } = pair;
    const own = await callRoute(GET, await signedRequest(a.users.viewer, 'GET', '/api/ai/generate-flow'));
    expect(await own.json()).toEqual({ channels: ['whatsapp', 'instagram'] });
    const other = await callRoute(GET, await signedRequest(b.users.agent, 'GET', '/api/ai/generate-flow'));
    expect(await other.json()).toEqual({ channels: ['whatsapp'] });
    expect(await generatorChannelsFor({ accountId: b.accountId, userId: b.users.agent.userId, role: 'agent' })).toEqual(['whatsapp']);

    mocks.generateReply.mockClear();
    const refused = await callRoute(POST, await signedRequest(b.users.agent, 'POST', '/api/ai/generate-flow', { goal: 'Reply to comments', channel: 'instagram' }));
    expect(refused.status).toBe(409);
    expect((await refused.json()).code).toBe('channel_off');
    expect(mocks.generateReply).not.toHaveBeenCalled();
  }, 60000);

  it('with the switch off both workspaces get WhatsApp only and Instagram is answered 503', async () => {
    const { a } = pair;
    vi.stubEnv('AI_FLOW_GENERATOR_INSTAGRAM_ENABLED', '');
    try {
      expect(await generatorChannelsFor({ accountId: a.accountId, userId: a.users.agent.userId, role: 'agent' })).toEqual(['whatsapp']);
      mocks.generateReply.mockClear();
      const res = await callRoute(POST, await signedRequest(a.users.agent, 'POST', '/api/ai/generate-flow', { goal: 'Reply to comments', channel: 'instagram' }));
      expect(res.status).toBe(503);
      expect((await res.json()).code).toBe('instagram_generator_off');
      expect(mocks.generateReply).not.toHaveBeenCalled();
    } finally {
      vi.stubEnv('AI_FLOW_GENERATOR_INSTAGRAM_ENABLED', 'true');
    }
  }, 60000);
});
