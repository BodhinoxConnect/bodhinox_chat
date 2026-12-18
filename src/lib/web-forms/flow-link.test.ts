// v2.4-f: a flow button's tracked link to this app's own /f/<key> gets the contact's signed ref.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ forms: [] as { id: string }[], links: [] as { contact_id: string | null; conversation_id: string | null }[], tenants: [] as unknown[], fail: false }));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({}) }));
vi.mock('@/lib/db/tenant', () => ({
  withTenant: async (context: unknown, fn: (tx: unknown) => Promise<unknown>) => {
    h.tenants.push(context);
    if (h.fail) throw new Error('db down');
    let call = 0;
    return fn({ $queryRaw: async () => (call++ === 0 ? h.forms : h.links) });
  },
}));

import { withWebFormRef } from './flow-link';
import { verifyFormRef } from './ref';

const ACCOUNT = '11111111-1111-4111-8111-111111111111', FORM = '44444444-4444-4444-8444-444444444444';
const CONTACT = '22222222-2222-4222-8222-222222222222', CONV = '33333333-3333-4333-8333-333333333333';
const hit = (url: string) => ({ account_id: ACCOUNT, link_id: '55555555-5555-4555-8555-555555555555', flow_run_id: '66666666-6666-4666-8666-666666666666', url });

beforeEach(() => {
  vi.stubEnv('WEB_FORMS_ENABLED', 'true');
  vi.stubEnv('APP_URL', 'https://app.example.test');
  vi.stubEnv('ENCRYPTION_KEY', 'ab'.repeat(32));
  h.forms = [{ id: FORM }];
  h.links = [{ contact_id: CONTACT, conversation_id: CONV }];
  h.tenants = [];
  h.fail = false;
});
afterEach(() => vi.unstubAllEnvs());

describe('withWebFormRef', () => {
  it('adds r to an own-origin /f/<key> link, replacing any r it had, inside the link\'s workspace', async () => {
    const out = new URL(await withWebFormRef(hit('https://app.example.test/f/abcdefghijkl?r=old&utm=x')));
    expect(out.pathname).toBe('/f/abcdefghijkl');
    expect(out.searchParams.get('utm')).toBe('x');
    expect(out.searchParams.getAll('r')).toHaveLength(1);
    expect(verifyFormRef(out.searchParams.get('r'), FORM)).toEqual({ contactId: CONTACT, conversationId: CONV });
    expect(h.tenants).toEqual([expect.objectContaining({ accountId: ACCOUNT, role: 'owner' })]);
  });

  it.each([
    'https://evil.example/f/abcdefghijkl', 'https://app.example.test/forms/abcdefghijkl', 'https://app.example.test/f/ABCDEFGHIJKL',
    'https://app.example.test/f/abc', 'https://app.example.test/f/abcdefghijkl/x', 'not a url',
  ])('leaves %s unchanged', async (url) => {
    expect(await withWebFormRef(hit(url))).toBe(url);
    expect(h.tenants).toEqual([]);
  });

  it('leaves the link unchanged with the switch off, for a form of another workspace, without a contact, and on a failure', async () => {
    const url = 'https://app.example.test/f/abcdefghijkl';
    vi.stubEnv('WEB_FORMS_ENABLED', '');
    expect(await withWebFormRef(hit(url))).toBe(url);
    vi.stubEnv('WEB_FORMS_ENABLED', 'true');
    h.forms = [];
    expect(await withWebFormRef(hit(url))).toBe(url);
    h.forms = [{ id: FORM }];
    h.links = [{ contact_id: CONTACT, conversation_id: null }];
    expect(await withWebFormRef(hit(url))).toBe(url);
    h.fail = true;
    expect(await withWebFormRef(hit(url))).toBe(url);
  });
});
