/// <reference types="vite/client" />
// Platform AI settings (migration 20270106000000_platform_ai_settings) on PostgreSQL: no tenant or
// console role can read the table; only the console role saves and lists (never a key), only the worker
// role reads keys for calls; every change writes one platform audit row with no key material; a
// rotation keeps the previous key until its window closes; a provider or endpoint change needs a new
// key; a disabled kind and an expired previous key are not handed out; the environment fallback applies
// only when no row exists.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import { closeFixture, fixtureDatabaseUrls, fixtureOwnerPool } from '@/test/tenancy/fixtures';
import { decrypt } from '@/lib/whatsapp/encryption';
import type { PlatformAdmin } from '@/types/platform';
import {
  clearPlatformAiCache, listPlatformAiSettings, platformAiRuntime, savePlatformAiSettings, storedPlatformAiKey, type PlatformAiSettingsInput,
} from './ai';

const databases = fixtureDatabaseUrls();
const platformUrl = process.env.TEST_PLATFORM_DATABASE_URL;
const pool = () => fixtureOwnerPool();
const tag = randomUUID().slice(0, 8);
const ops: PlatformAdmin = { userId: randomUUID(), sessionId: randomUUID(), email: `ai-ops-${tag}@bodhinox.test`, role: 'super_admin', owner: true,
  accountId: randomUUID() };
const KEY_A = `sk-test-aaaa-${tag}-AAA1`;
const KEY_B = `sk-test-bbbb-${tag}-BBB2`;
const KEY_C = `sk-test-cccc-${tag}-CCC3`;

const input = (over: Partial<PlatformAiSettingsInput> = {}): PlatformAiSettingsInput => ({
  kind: 'chat', provider: 'openai', model: 'gpt-4o-mini', baseUrl: null, apiKey: null, status: 'active', keepPreviousHours: 24,
  reason: 'Setting the platform AI key', ...over,
});
const audit = async () => (await pool().query<{ action: string; target_ref: string; reason: string; detail: Record<string, unknown> }>(
  'SELECT action, target_ref, reason, detail FROM platform_audit_log WHERE admin_email=$1 ORDER BY created_at, id', [ops.email])).rows;
const runtime = async (kind: 'chat' | 'embedding') => {
  clearPlatformAiCache();
  return platformAiRuntime(kind);
};

describe.skipIf(!databases || !platformUrl)('platform AI settings on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    await pool().query('DELETE FROM platform_ai_settings');
  });
  afterAll(async () => {
    // The platform audit log is append-only: its rows stay (tagged with this run's admin email).
    await pool().query('DELETE FROM platform_ai_settings');
    vi.unstubAllEnvs();
    await closeFixture();
    await disconnectDatabases();
  });

  it('uses the environment key only while the console has no row', async () => {
    vi.stubEnv('PLATFORM_AI_EMBEDDING_KEY', 'sk-env-embedding-0000');
    expect(await runtime('embedding')).toMatchObject({ source: 'env', apiKey: 'sk-env-embedding-0000', model: 'text-embedding-3-small' });
    await savePlatformAiSettings(ops, input({ kind: 'embedding', model: 'text-embedding-3-small', apiKey: KEY_A }));
    expect(await runtime('embedding')).toMatchObject({ source: 'console', apiKey: KEY_A });
    // Off means off: no fallback to the environment.
    await savePlatformAiSettings(ops, input({ kind: 'embedding', model: 'text-embedding-3-small', status: 'disabled', reason: 'Turning embeddings off' }));
    expect(await runtime('embedding')).toBeNull();
    vi.unstubAllEnvs();
  });

  it('stores the key encrypted, lists it as a hint only, and audits the change without key material', async () => {
    const before = (await audit()).length;
    const saved = await savePlatformAiSettings(ops, input({ apiKey: KEY_A }));
    expect(saved).toMatchObject({ changed: true, settings: { kind: 'chat', keySet: true, keyHint: 'AAA1', previousKeyHint: null, updatedBy: ops.email } });

    const raw = (await pool().query('SELECT api_key, key_hint FROM platform_ai_settings WHERE kind=$1', ['chat'])).rows[0];
    expect(raw.api_key).not.toContain(KEY_A);
    expect(decrypt(raw.api_key)).toBe(KEY_A);

    const listed = JSON.stringify(await listPlatformAiSettings());
    expect(listed).not.toContain(KEY_A);
    expect(listed).not.toContain(raw.api_key);
    expect(listed).not.toMatch(/api_?key"/i);

    const rows = (await audit()).slice(before);
    expect(rows.map((r) => [r.action, r.target_ref, r.reason])).toEqual([['ai_settings.changed', 'chat', 'Setting the platform AI key']]);
    expect(rows[0].detail).toMatchObject({ kind: 'chat', provider: 'openai', model: 'gpt-4o-mini', key_rotated: true, before: null });
    const detail = JSON.stringify(rows[0].detail);
    expect(detail).not.toContain(KEY_A);
    expect(detail).not.toContain(raw.api_key);
    expect(detail).not.toContain('AAA1');

    expect(await runtime('chat')).toEqual({ kind: 'chat', provider: 'openai', model: 'gpt-4o-mini', baseUrl: null, apiKey: KEY_A,
      previousApiKey: null, source: 'console' });
  });

  it('keeps the previous key working until its window closes during a rotation', async () => {
    const rotated = await savePlatformAiSettings(ops, input({ apiKey: KEY_B, keepPreviousHours: 24, reason: 'Rotating the platform key' }));
    expect(rotated.settings).toMatchObject({ keyHint: 'BBB2', previousKeyHint: 'AAA1' });
    expect(new Date(rotated.settings.previousKeyExpiresAt!).getTime()).toBeGreaterThan(Date.now() + 23 * 3_600_000);
    expect(await runtime('chat')).toMatchObject({ apiKey: KEY_B, previousApiKey: KEY_A });

    // A model change keeps both keys and the window.
    await savePlatformAiSettings(ops, input({ model: 'gpt-4o', reason: 'Moving to a bigger model' }));
    expect(await runtime('chat')).toMatchObject({ model: 'gpt-4o', apiKey: KEY_B, previousApiKey: KEY_A });

    // Once the window has passed the previous key is no longer handed out or shown.
    await pool().query("UPDATE platform_ai_settings SET previous_key_expires_at = now() - interval '1 minute' WHERE kind='chat'");
    expect(await runtime('chat')).toMatchObject({ apiKey: KEY_B, previousApiKey: null });
    expect((await listPlatformAiSettings()).find((s) => s.kind === 'chat')).toMatchObject({ previousKeyHint: null, previousKeyExpiresAt: null });

    // "Stop it now" drops the old key at once.
    await savePlatformAiSettings(ops, input({ model: 'gpt-4o', apiKey: KEY_C, keepPreviousHours: 0, reason: 'Old key was leaked' }));
    expect(await runtime('chat')).toMatchObject({ apiKey: KEY_C, previousApiKey: null });
  });

  it('writes nothing when nothing changed', async () => {
    const before = (await audit()).length;
    expect((await savePlatformAiSettings(ops, input({ model: 'gpt-4o', reason: 'Saving again by accident' }))).changed).toBe(false);
    expect((await audit()).length).toBe(before);
  });

  it('never sends a stored key to a new provider or endpoint', async () => {
    const compatible = input({ provider: 'openai_compatible', baseUrl: 'https://openrouter.ai/api/v1', model: 'openai/gpt-4o-mini',
      reason: 'Moving chat to OpenRouter' });
    await expect(savePlatformAiSettings(ops, compatible)).rejects.toMatchObject({ status: 400, code: 'ai_key_required' });
    expect(await storedPlatformAiKey(compatible)).toBeNull();
    const moved = await savePlatformAiSettings(ops, { ...compatible, apiKey: KEY_A });
    expect(moved.settings).toMatchObject({ provider: 'openai_compatible', keyHint: 'AAA1', previousKeyHint: null });
    expect(await runtime('chat')).toMatchObject({ baseUrl: 'https://openrouter.ai/api/v1', apiKey: KEY_A, previousApiKey: null });
    expect(await storedPlatformAiKey(compatible)).toBe(KEY_A);
  });

  it('refuses a missing reason and values the database does not accept', async () => {
    await expect(savePlatformAiSettings(ops, input({ reason: 'short' }))).rejects.toMatchObject({ code: 'reason_required' });
    await expect(savePlatformAiSettings(ops, input({ kind: 'embedding', provider: 'anthropic', apiKey: KEY_B })))
      .rejects.toMatchObject({ code: 'invalid_ai_settings' });
    await expect(savePlatformAiSettings(ops, input({ keepPreviousHours: 500, apiKey: KEY_B }))).rejects.toMatchObject({ code: 'invalid_ai_settings' });
  });

  it('keeps the table and the key reader away from the app and console roles', async () => {
    const app = new pg.Client({ connectionString: databases!.app });
    const worker = new pg.Client({ connectionString: databases!.worker });
    const platform = new pg.Client({ connectionString: platformUrl });
    await Promise.all([app.connect(), worker.connect(), platform.connect()]);
    try {
      const denied = expect.objectContaining({ code: '42501' });
      for (const client of [app, worker, platform]) {
        await expect(client.query('SELECT * FROM platform_ai_settings')).rejects.toEqual(denied);
        await expect(client.query("UPDATE platform_ai_settings SET status='disabled'")).rejects.toEqual(denied);
      }
      for (const client of [app, platform]) await expect(client.query("SELECT * FROM platform_ai_runtime('chat')")).rejects.toEqual(denied);
      for (const client of [app, worker]) {
        await expect(client.query('SELECT crm_platform_ai_settings()')).rejects.toEqual(denied);
        await expect(client.query(`SELECT crm_platform_ai_settings_set('x@y.test', 'reason long enough', 'chat', 'openai', 'gpt-4o', NULL,
          NULL, NULL, 0, 'disabled')`)).rejects.toEqual(denied);
      }
      // The worker role (also held by the web process) reads the encrypted key, nothing more.
      const row = (await worker.query("SELECT * FROM platform_ai_runtime('chat')")).rows[0];
      expect(Object.keys(row).sort()).toEqual(['api_key', 'base_url', 'model', 'previous_api_key', 'provider', 'status', 'updated_at']);
      expect(row.api_key).not.toContain(KEY_A);
      // The console read carries no key.
      const listed = JSON.stringify((await platform.query('SELECT crm_platform_ai_settings() AS list')).rows[0].list);
      expect(listed).not.toContain(row.api_key);
      expect(listed).not.toContain(KEY_A);
    } finally {
      await Promise.all([app.end(), worker.end(), platform.end()]);
    }
  });
});
