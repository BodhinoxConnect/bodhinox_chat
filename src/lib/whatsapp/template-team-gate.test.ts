import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The check at send time (v3.1-d). The SQL itself is proven on PostgreSQL in template-organise.integration.test.ts.
interface Row { language: string | null; deleting: boolean; allowed: boolean }
const db = vi.hoisted(() => ({ rows: [] as unknown[], withTenant: vi.fn() }));
vi.mock('@/lib/db/tenant', () => ({ withTenant: db.withTenant }));
import { templateSendRefusalFor } from './template-team-gate';

const ctx = (role: string) => ({ accountId: '11111111-1111-4111-8111-111111111111', userId: '22222222-2222-4222-8222-222222222222', role }) as never;
const ID = { id: '33333333-3333-4333-8333-333333333333' };
const row = (over: Partial<Row> = {}): Row => ({ language: 'en_US', deleting: false, allowed: true, ...over });

beforeEach(() => {
  vi.stubEnv('TEMPLATE_ORGANISE_ENABLED', 'true');
  db.rows = [];
  db.withTenant.mockReset().mockImplementation(async (_ctx, run) => run({ $queryRaw: async () => db.rows }));
});
afterEach(() => vi.unstubAllEnvs());

describe('templateSendRefusalFor', () => {
  it('asks nothing while the switch is off', async () => {
    vi.stubEnv('TEMPLATE_ORGANISE_ENABLED', '');
    db.rows = [row({ allowed: false, deleting: true })];
    expect(await templateSendRefusalFor(ctx('agent'), ID)).toBeNull();
    expect(db.withTenant).not.toHaveBeenCalled();
  });

  it('refuses an agent or viewer outside the teams, and nobody else', async () => {
    db.rows = [row({ allowed: false })];
    for (const role of ['agent', 'viewer']) expect(await templateSendRefusalFor(ctx(role), ID)).toBe('team');
    for (const role of ['admin', 'owner']) expect(await templateSendRefusalFor(ctx(role), ID)).toBeNull();
    db.rows = [row()];
    expect(await templateSendRefusalFor(ctx('agent'), ID)).toBeNull();
  });

  it('refuses one being deleted for every role', async () => {
    db.rows = [row({ deleting: true })];
    for (const role of ['agent', 'admin', 'owner']) expect(await templateSendRefusalFor(ctx(role), ID)).toBe('deleting');
  });

  it('leaves an unknown template and a malformed id to the caller', async () => {
    expect(await templateSendRefusalFor(ctx('agent'), ID)).toBeNull();
    db.withTenant.mockClear();
    expect(await templateSendRefusalFor(ctx('agent'), { id: 'not-an-id' })).toBeNull();
    expect(db.withTenant).not.toHaveBeenCalled();
  });

  it('checks the copy the send would pick, also when the language differs only by region', async () => {
    db.rows = [row({ language: 'en_US', allowed: false }), row({ language: 'hi' })];
    expect(await templateSendRefusalFor(ctx('agent'), { name: 'promo', language: 'hi' })).toBeNull();
    expect(await templateSendRefusalFor(ctx('agent'), { name: 'promo', language: 'en_US' })).toBe('team');
    expect(await templateSendRefusalFor(ctx('agent'), { name: 'promo', language: 'en' })).toBe('team');
  });

  it('checks every language when none is named', async () => {
    db.rows = [row(), row({ language: 'hi', allowed: false })];
    expect(await templateSendRefusalFor(ctx('agent'), { name: 'promo' })).toBe('team');
  });
});
