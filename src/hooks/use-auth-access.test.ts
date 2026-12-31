// v3.2-b: how the browser waits for a custom role's levels and reads them again. A plain role never asks for them.
import type { ReactElement } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  authFetch: vi.fn(), session: null as unknown, listener: null as null | ((event: string, session: unknown) => void),
}));
vi.mock('react', async (original) => (await import('@/test/hook-runner')).withRunner(await original<typeof import('react')>()));
vi.mock('@/lib/auth/client', () => ({ authFetch: h.authFetch }));
vi.mock('@/lib/data/client', () => {
  const query = { select: () => query, eq: () => query, maybeSingle: async () => ({ data: { id: 'p', account_id: 'a', account_role: 'viewer' }, error: null }) };
  return { createClient: () => ({
    from: () => query,
    auth: {
      getSession: async () => ({ data: { session: h.session }, error: null }),
      onAuthStateChange: (listener: typeof h.listener) => { h.listener = listener; return { data: { subscription: { unsubscribe() {} } } }; },
    },
  }) };
});

import { mount } from '@/test/hook-runner';
import { AuthProvider, type AuthContextValue } from './use-auth';

const session = (accountId: string, customRole = true) => ({ user: { id: 'u' }, accountId, role: 'viewer', ...(customRole && { customRole }) });
const answer = (name: string) => Response.json({ name, role: 'viewer', levels: { shop: 'admin' }, features: [], time_zone: 'Asia/Dubai' });
/** Every my-access request, answered by hand. */
let asked: ((response: Response) => void)[];
const events = { window: new EventTarget(), document: Object.assign(new EventTarget(), { visibilityState: 'visible' }) };
let app: ReturnType<typeof mount<ReactElement<{ value: AuthContextValue }>>>;
const auth = () => app.result().props.value;

beforeEach(() => {
  asked = [];
  h.authFetch.mockReset().mockImplementation(() => new Promise((resolve) => { asked.push(resolve); }));
  vi.stubGlobal('window', events.window);
  vi.stubGlobal('document', events.document);
});
afterEach(() => { app.unmount(); vi.unstubAllGlobals(); });
const start = async (first: unknown) => {
  h.session = first;
  app = mount(() => AuthProvider({ children: null }) as ReactElement<{ value: AuthContextValue }>);
  await app.settle();
};

it('keeps waiting for the workspace that is open now, not for the one before it', async () => {
  await start(session('a'));
  expect(auth().loading).toBe(true);
  h.listener!('SIGNED_IN', session('b'));
  await app.settle();
  expect(asked).toHaveLength(2);
  asked[0](answer('Old'));
  await app.settle();
  expect(auth()).toMatchObject({ loading: true, access: null });
  asked[1](answer('New'));
  await app.settle();
  expect(auth()).toMatchObject({ loading: false, access: { name: 'New', timeZone: 'Asia/Dubai' } });
});

it('reads the levels again when the connection is back', async () => {
  await start(session('a'));
  asked[0](answer('Before'));
  await app.settle();
  events.window.dispatchEvent(new Event('online'));
  expect(asked).toHaveLength(2);
  asked[1](answer('After'));
  await app.settle();
  expect(auth().access?.name).toBe('After');
});

it('never asks for a member with a plain role', async () => {
  await start(session('a', false));
  events.window.dispatchEvent(new Event('online'));
  events.document.dispatchEvent(new Event('visibilitychange'));
  await app.settle();
  expect(auth()).toMatchObject({ loading: false, access: null });
  expect(h.authFetch).not.toHaveBeenCalled();
});
