import { beforeEach, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const h = vi.hoisted(() => ({ role: 'admin', sql: [] as string[], values: [] as unknown[][], fail: null as unknown, saved: 'acme', region: null as string | null }));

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
vi.mock('@/lib/db/tenant', () => ({
  withTenant: async (_t: unknown, fn: (tx: unknown) => unknown) => fn({
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      h.sql.push(strings.join('?'));
      h.values.push(values);
      if (h.fail && strings.join('?').includes('UPDATE accounts')) throw h.fail;
      const sql = strings.join('?');
      if (sql.startsWith('SELECT slug')) return [{ slug: 'acme' }];
      return [{ name: 'Acme Ltd', default_language: 'es', region_format: h.region, slug: sql.includes('UPDATE accounts') ? h.saved : 'acme' }];
    },
    $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => { h.sql.push(strings.join('?')); h.values.push(values); return 1; },
  }),
}));

import { GET, PUT } from './route';
import { parseWorkspaceUpdate, WorkspaceSettingsError } from '@/lib/settings/workspace-settings';

const put = (body: unknown) => new Request('http://x/api/account/workspace', { method: 'PUT', body: JSON.stringify(body) });

beforeEach(() => {
  h.role = 'admin';
  h.sql = [];
  h.values = [];
  h.fail = null;
  h.saved = 'acme';
  h.region = null;
  delete process.env.REGION_FORMAT_ENABLED;
  delete process.env.APP_EXTRA_LOCALES;
});

it('lets any member read the name and default language, saying whether they can edit', async () => {
  h.role = 'viewer';
  const res = await GET();
  expect(await res.json()).toEqual({ workspace: { name: 'Acme Ltd', default_language: 'es', region_format: null, slug: 'acme' }, can_edit: false, languages: ['en', 'es', 'ko', 'pt'], regions: [] });
});

it.each(['agent', 'viewer'])('refuses a %s save without writing', async (role) => {
  h.role = role;
  expect((await PUT(put({ name: 'New' }))).status).toBe(403);
  expect(h.sql).toEqual([]);
});

it('saves for an admin, scoped to the session workspace, and audits field names only', async () => {
  const res = await PUT(put({ name: '  Acme Ltd  ', default_language: 'es' }));
  expect(res.status).toBe(200);
  expect(h.sql[0]).toContain('UPDATE accounts');
  expect(h.values[0]).toContain(ACCOUNT);
  expect(h.values[0]).toContain('Acme Ltd');
  expect(h.sql[1]).toContain('INSERT INTO audit_logs');
  expect(JSON.stringify(h.values[1])).not.toContain('Acme Ltd');
});

it('rejects invalid bodies', async () => {
  for (const body of [{}, { name: '' }, { name: 'x'.repeat(81) }, { default_language: 'fr' }, { name: 'A', account_id: ACCOUNT }])
    expect((await PUT(put(body))).status, JSON.stringify(body)).toBe(400);
  expect(h.sql).toEqual([]);
});

it('refuses an invalid or reserved link name without writing', async () => {
  for (const [slug, code] of [['ab', 'invalid_slug'], ['Bad Name', 'invalid_slug'], ['a--b', 'invalid_slug'], [7, 'invalid_slug'], ['login', 'reserved_slug'], ['whatsapp-shop', 'reserved_slug']] as const) {
    const res = await PUT(put({ slug }));
    expect(res.status, String(slug)).toBe(400);
    expect((await res.json()).code).toBe(code);
  }
  expect(h.sql).toEqual([]);
});

it('answers 409 slug_taken when another workspace has the link name', async () => {
  h.fail = Object.assign(new Error('duplicate'), { code: 'P2010', meta: { code: '23505' } });
  const res = await PUT(put({ slug: 'taken-name' }));
  expect(res.status).toBe(409);
  expect((await res.json()).code).toBe('slug_taken');
});

it('saves a new link name lowercased, in the session workspace, and audits the old and new names', async () => {
  h.saved = 'new-name';
  const res = await PUT(put({ slug: ' New-Name ' }));
  expect(res.status).toBe(200);
  expect((await res.json()).workspace.slug).toBe('new-name');
  const update = h.sql.findIndex((s) => s.includes('UPDATE accounts'));
  expect(h.values[update]).toEqual(expect.arrayContaining(['new-name', ACCOUNT]));
  const audit = h.sql.findIndex((s) => s.includes("'workspace.slug_changed'"));
  expect(JSON.parse(String(h.values[audit].at(-1)))).toEqual({ old_slug: 'acme', new_slug: 'new-name' });
});

it('does not audit a link name change when the name is unchanged', async () => {
  expect((await PUT(put({ slug: 'acme' }))).status).toBe(200);
  expect(h.sql.some((s) => s.includes("'workspace.slug_changed'"))).toBe(false);
});
it('parses updates strictly', () => {
  expect(parseWorkspaceUpdate({ default_language: null })).toEqual({ default_language: null });
  expect(() => parseWorkspaceUpdate([])).toThrow(WorkspaceSettingsError);
});

it('offers and stores Hindi only while APP_EXTRA_LOCALES lists it, and only for admins', async () => {
  const refused = await PUT(put({ default_language: 'hi' }));
  expect(refused.status).toBe(400);
  expect((await refused.json()).code).toBe('invalid_language');
  process.env.APP_EXTRA_LOCALES = 'hi';
  expect((await (await GET()).json()).languages).toEqual(['en', 'es', 'ko', 'pt', 'hi']);
  h.sql = [];
  h.values = [];
  h.role = 'agent';
  expect((await PUT(put({ default_language: 'hi' }))).status).toBe(403);
  expect(h.sql).toEqual([]);
  h.role = 'admin';
  expect((await PUT(put({ default_language: 'hi' }))).status).toBe(200);
  expect(h.values[0]).toContain('hi');
  delete process.env.APP_EXTRA_LOCALES;
});

it('stores a region format for admins and owners while the switch is on, and audits the change without the value', async () => {
  process.env.REGION_FORMAT_ENABLED = 'true';
  h.region = 'en-IN';
  const read = await (await GET()).json();
  expect(read.workspace.region_format).toBe('en-IN');
  expect(read.regions).toHaveLength(15);
  for (const role of ['admin', 'owner']) {
    h.role = role;
    h.sql = [];
    h.values = [];
    const res = await PUT(put({ region_format: 'en-IN' }));
    expect(res.status, role).toBe(200);
    expect((await res.json()).workspace.region_format).toBe('en-IN');
    expect(h.values[0]).toEqual(expect.arrayContaining(['en-IN', ACCOUNT]));
    const audit = h.sql.findIndex((s) => s.includes('INSERT INTO audit_logs'));
    expect(JSON.stringify(h.values[audit])).toContain('region_changed');
    expect(JSON.stringify(h.values[audit])).not.toContain('en-IN');
  }
  h.sql = [];
  h.role = 'agent';
  expect((await PUT(put({ region_format: 'en-IN' }))).status).toBe(403);
  h.role = 'admin';
  expect((await PUT(put({ region_format: 'en_IN' }))).status).toBe(400);
  expect(h.sql).toEqual([]);
});

it('refuses and hides region formats while the switch is off', async () => {
  h.region = 'en-IN';
  const read = await (await GET()).json();
  expect([read.workspace.region_format, read.regions]).toEqual([null, []]);
  h.sql = [];
  const res = await PUT(put({ region_format: 'en-IN' }));
  expect(res.status).toBe(400);
  expect((await res.json()).code).toBe('invalid_region');
  expect(h.sql).toEqual([]);
});
