// V1 batch A on a real PostgreSQL: the workspace's holding message is saved by an admin (writeAiSettings),
// read back by the worker (resolveHoldingMessage), refused for an agent by RLS and by the DB CHECK when too
// long, never seen by another workspace, and audited as 'set'/'cleared' without its text.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantPair } from '@/test/tenancy/fixtures';
import { effectiveLocale } from '@/lib/i18n/locales';
import { defaultHoldingMessage, resolveHoldingMessage } from './holding-message';
import { readAiSettings, writeAiSettings } from './settings';

const databases = fixtureDatabaseUrls();
const TEXT = 'Thanks for your patience. A teammate will reply here soon.';

describe.skipIf(!databases)('workspace holding message (real database)', () => {
  let pair: TenantPair;

  beforeAll(async () => { pair = await createTenantPair({ label: 'v1hold' }); }, 120000);
  afterAll(async () => {
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60000);

  it('an admin saves it, the worker sends it, and workspace B never sees it', async () => {
    const { a, b } = pair;
    const admin = a.users.admin;
    await withTenant(admin.context, (tx) => writeAiSettings(tx, { accountId: a.accountId, userId: admin.userId }, { holding_message: TEXT }), getPrisma());
    expect(await resolveHoldingMessage(a.accountId)).toBe(TEXT);
    // Workspace B has its own standard message (in its language) and cannot read A's row.
    await fixtureOwnerPool().query("UPDATE accounts SET default_language='es' WHERE id=$1", [b.accountId]);
    expect(await resolveHoldingMessage(b.accountId)).toBe(defaultHoldingMessage('es'));
    const seenByB = await withTenant(b.users.owner.context, (tx) => readAiSettings(tx, a.accountId), getPrisma());
    expect(seenByB.holding_message).toBeNull();
  });

  it('refuses an agent write through RLS and a 301-character message through the DB check', async () => {
    const { a } = pair;
    const agent = a.users.agent;
    await expect(withTenant(agent.context, (tx) => tx.$executeRaw`UPDATE ai_workspace_settings SET holding_message='hijack'
      WHERE account_id=${a.accountId}::uuid`, getPrisma())).resolves.toBe(0);
    await expect(withTenant(agent.context, (tx) => writeAiSettings(tx, { accountId: a.accountId, userId: agent.userId },
      { holding_message: 'hijack' }), getPrisma())).rejects.toThrow();
    const admin = a.users.admin;
    await expect(withTenant(admin.context, (tx) => writeAiSettings(tx, { accountId: a.accountId, userId: admin.userId },
      { holding_message: 'x'.repeat(301) }), getPrisma())).rejects.toThrow();
    expect(await resolveHoldingMessage(a.accountId)).toBe(TEXT);
  });

  it('audits set and cleared without the text, and clearing returns to the standard message', async () => {
    const { a } = pair;
    const admin = a.users.admin;
    await withTenant(admin.context, (tx) => writeAiSettings(tx, { accountId: a.accountId, userId: admin.userId }, { holding_message: null }), getPrisma());
    const lang = (await fixtureOwnerPool().query('SELECT default_language FROM accounts WHERE id=$1', [a.accountId])).rows[0].default_language;
    expect(await resolveHoldingMessage(a.accountId)).toBe(defaultHoldingMessage(effectiveLocale(null, lang)));
    const audits = (await fixtureOwnerPool().query("SELECT metadata FROM audit_logs WHERE account_id=$1 AND action='ai.settings_updated' ORDER BY created_at",
      [a.accountId])).rows.map((r) => r.metadata);
    expect(audits.map((m) => m.holding_message)).toEqual(['set', 'cleared']);
    expect(JSON.stringify(audits)).not.toContain(TEXT);
  });
});
