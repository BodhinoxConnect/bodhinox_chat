// Inventory (v3.2-a): every API handler has an area, or is on the named list of addresses with no workspace member behind it.
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { resources } from '@/lib/data/contracts';
import { rpcContracts } from '@/lib/repositories/rpc-contracts';
import { AREAS, areaOfPath, OPERATION_AREAS, ROUTE_AREAS, routeRuleIndex, TABLE_AREAS, tableArea, type RouteArea } from './route-areas';

const root = join(process.cwd(), 'src/app/api');
const routes = (readdirSync(root, { recursive: true, encoding: 'utf8' }))
  .map((file) => file.replaceAll('\\', '/'))
  .filter((file) => /(^|\/)route\.tsx?$/.test(file))
  .map((file) => ({ file, segments: file.split('/').slice(0, -1) }))
  // Shared helpers in private folders (_lib/route.ts) are no addresses.
  .filter(({ segments }) => !segments.some((segment) => segment.startsWith('_')));
/** The address with every [param] filled in. */
const addressOf = (segments: string[]) => `/api/${segments.map((s) => (s.startsWith('[') ? 'x1' : s)).join('/')}`;
const allowed = new Set<RouteArea>([...AREAS, 'own', 'outside']);

describe('area of every API route', () => {
  it('finds the route files', () => {
    expect(routes.length).toBeGreaterThan(850);
    expect(relative(process.cwd(), root).replaceAll('\\', '/')).toBe('src/app/api');
  });

  it('gives every route an area', () => {
    const missing = routes.filter(({ segments }) => segments[0] !== 'crm')
      .map(({ segments }) => addressOf(segments)).filter((address) => !allowed.has(areaOfPath(address) as RouteArea));
    expect(missing, 'add a rule to ROUTE_AREAS in src/lib/auth/route-areas.ts').toEqual([]);
  });

  it('has no rule that matches nothing', () => {
    const used = new Set(routes.map(({ segments }) => routeRuleIndex(segments.map((s) => (s.startsWith('[') ? 'x1' : s)))));
    expect(ROUTE_AREAS.filter((_, index) => !used.has(index)).map(([prefix]) => prefix)).toEqual([]);
  });

  it('keeps addresses that read a workspace session off the outside list', () => {
    const session = /\b(requireRole|requireSession|resolveSession|getCurrentAccount|resolveEnrollmentSession)\b|@\/lib\/data\/server/;
    const wrong = routes.filter(({ segments }) => areaOfPath(addressOf(segments)) === 'outside')
      // Sign-in and the platform console have their own checks and never read workspace data by role.
      .filter(({ segments }) => segments[0] !== 'auth' && segments[0] !== 'platform')
      .filter(({ file }) => session.test(readFileSync(join(root, file), 'utf8'))).map(({ file }) => file);
    expect(wrong).toEqual([]);
  });

  it('covers every browser table and operation of /api/crm, and nothing else', () => {
    const tables = Object.values(resources).filter((resource) => resource.browser);
    expect(Object.keys(TABLE_AREAS).sort()).toEqual(tables.map((resource) => resource.table).sort());
    for (const resource of tables) expect(areaOfPath(`/api/crm/${resource.slug}`), resource.slug).toBe(TABLE_AREAS[resource.table]);
    const operations = Object.values(rpcContracts).filter((contract) => contract.browser).map((contract) => contract.slug);
    expect(Object.keys(OPERATION_AREAS).sort()).toEqual(operations.sort());
    for (const slug of operations) expect(areaOfPath(`/api/crm/actions/${slug}`), slug).toBe(OPERATION_AREAS[slug]);
  });

  it('covers every live-update table', () => {
    const source = readFileSync(join(root, 'events/route.ts'), 'utf8');
    const listed = [...(/const tables = new Set\(\[([\s\S]*?)\]\)/.exec(source)?.[1] ?? '').matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
    expect(listed.length).toBeGreaterThan(5);
    for (const table of listed) expect(tableArea(table), table).not.toBeNull();
  });
});

describe('areaOfPath', () => {
  it('puts the exceptions before their prefix', () => {
    expect(areaOfPath('/api/whatsapp/send')).toBe('chats');
    expect(areaOfPath('/api/whatsapp/config')).toBe('channels');
    expect(areaOfPath('/api/whatsapp/numbers/abc/calling/hours')).toBe('calls');
    expect(areaOfPath('/api/whatsapp/numbers/abc/profile')).toBe('channels');
    expect(areaOfPath('/api/whatsapp/numbers/abc/username')).toBe('channels');
    expect(areaOfPath('/api/instagram/accounts/abc/collaboration-invites')).toBe('channels');
    expect(areaOfPath('/api/contacts/abc/payments')).toBe('shop');
    expect(areaOfPath('/api/contacts/abc/addresses')).toBe('shop');
    expect(areaOfPath('/api/contacts/abc/addresses/def')).toBe('shop');
    expect(areaOfPath('/api/contacts/abc')).toBe('contacts');
    for (const path of ['/api/contacts/abc/archive', '/api/contacts/views', '/api/contacts/views/abc', '/api/tags', '/api/tags/abc', '/api/tags/bulk']) expect(areaOfPath(path), path).toBe('contacts');
    expect(areaOfPath('/api/account/members/abc')).toBe('own');
    expect(areaOfPath('/api/account/mobile-config')).toBe('own');
    // Role management and "what may I do" run with the standing role: never an admin, and never closed.
    for (const path of ['/api/account/roles', '/api/account/roles/abc', '/api/account/my-access']) expect(areaOfPath(path), path).toBe('own');
    expect(areaOfPath('/api/billing/subscription/')).toBe('billing');
    for (const path of ['connection', 'senders']) expect(areaOfPath(`/api/sms/${path}`), path).toBe('channels');
    for (const path of ['test', 'messages']) expect(areaOfPath(`/api/sms/${path}`), path).toBe('chats');
    expect(areaOfPath('/api/sms/templates/abc')).toBe('templates');
    expect(areaOfPath('/api/integrations/sms/webhook/abc')).toBe('outside');
    // v2.3-b: the stop button has no member behind it; a member's SMS consent change belongs to contacts.
    expect(areaOfPath('/api/public/sms-stop/Ab3dE6gH9k')).toBe('outside');
    expect(areaOfPath('/api/contacts/abc/consent')).toBe('contacts');
  });

  it('knows nothing about an address nobody listed', () => {
    for (const path of ['/api', '/api/', '/api/new-feature', '/api/contactsx', '/api/crm', '/api/crm/api-keys', '/api/crm/toString',
      '/api/crm/actions/broadcast-create', '/api/crm/actions/contacts-by-tags/x', '/api/ops'])
      expect(areaOfPath(path), path).toBeNull();
  });

  it('cannot be led to another area by an encoded or broken address', () => {
    expect(areaOfPath('/api/whatsapp/%73end')).toBe('chats');
    expect(areaOfPath('/%61pi/contacts')).toBe('contacts');
    for (const path of ['//api/contacts', '/api//contacts', '/api/calls/../contacts', '/api/calls/%2e%2e/contacts', '/api/whatsapp%2Fsend', '/api/%E0%A4%A'])
      expect(areaOfPath(path), path).toBeNull();
  });

  it('answers page for anything that is not an API address', () => {
    for (const path of ['/', '/inbox', '/settings', '/apiary', '/whatsapp/send']) expect(areaOfPath(path), path).toBe('page');
  });
});
