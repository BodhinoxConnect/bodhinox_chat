// What the Meta ads connection sends when it connects, reconnects, disconnects and saves. The hook runs without a page:
// React's state and effects are replaced by plain ones, run again after each step.
import { beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  slots: [] as unknown[], deps: [] as (unknown[] | undefined)[], at: 0, effects: [] as (() => void)[],
  status: {} as Record<string, unknown>, connectAnswer: {} as { ok: boolean; body: unknown }, sent: [] as string[], asked: [] as { title: string; body?: unknown }[], said: [] as string[],
}));
vi.mock('react', async (original) => {
  const useState = (first: unknown) => {
    const i = h.at++;
    if (!(i in h.slots)) h.slots[i] = first;
    return [h.slots[i], (next: unknown) => { h.slots[i] = next; }];
  };
  const useEffect = (run: () => void, deps?: unknown[]) => {
    const i = h.at++;
    if (!h.deps[i] || deps?.some((d, n) => d !== h.deps[i]![n])) h.effects.push(run);
    h.deps[i] = deps;
  };
  const useCallback = (fn: unknown) => { const i = h.at++; return (h.slots[i] ??= fn); };
  return { ...(await original<object>()), useState, useEffect, useCallback };
});
vi.mock('next-intl', () => { const t = (key: string) => key; return { useTranslations: () => t }; });
vi.mock('sonner', () => ({ toast: { error: (m: string) => h.said.push(m), success: (m: string) => h.said.push(m), info: (m: string) => h.said.push(m) } }));
vi.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => async (ask: { title: string }) => { h.asked.push(ask); return true; } }));
vi.mock('@/lib/auth/client', () => ({
  authFetch: async (url: string, init: RequestInit) => {
    const answer = (ok: boolean, body: unknown) => ({ ok, status: ok ? 200 : 409, json: async () => body });
    if (url === '/api/meta-ads/status') return answer(true, h.status);
    h.sent.push(`${init.method ?? 'GET'} ${url}${init.body ? ` ${init.body}` : ''}`);
    if (url === '/api/meta-ads/connect') return answer(h.connectAnswer.ok, h.connectAnswer.body);
    return answer(true, { adAccounts: [], pages: [], connection: {} });
  },
}));

import { disconnectQuestion, loginOutcome, useMetaConnection } from './use-meta-connection';

const login = (id: string, status: string) => ({ id, status, adAccountName: id, missingScopes: { insights: [], leads: [], capi: [] } });
const hook = async () => {
  let result!: ReturnType<typeof useMetaConnection>;
  for (let i = 0; i < 4; i++) {
    h.at = 0;
    // eslint-disable-next-line react-hooks/rules-of-hooks -- on purpose: each call is one render
    result = useMetaConnection({ canEdit: true });
    for (const run of h.effects.splice(0)) run();
    await new Promise((done) => setTimeout(done, 0));
  }
  h.at = 0;
  return result;
};
const several = (...connections: ReturnType<typeof login>[]) => ({ enabled: true, appId: '1', loginConfigId: '2', multiLogin: true, connections, connection: connections[0] ?? null });
const LOGIN = 'POST /api/meta-ads/connect {"accessToken":"t"}';

beforeEach(() => {
  Object.assign(h, { slots: [], deps: [], at: 0, effects: [], sent: [], asked: [], said: [] });
  vi.stubGlobal('window', { FB: { init: () => {}, login: (done: (r: unknown) => void) => done({ authResponse: { accessToken: 't' } }) } });
});

it('reconnecting one of several logins renews it in place: nothing is disconnected', async () => {
  h.status = several(login('a', 'active'), login('b', 'token_invalid'));
  h.connectAnswer = { ok: true, body: { connection: login('b', 'active') } };
  const meta = await hook();
  await meta.reconnect(meta.logins![1]);
  expect(h.sent).toEqual([LOGIN]);
  expect(h.asked).toMatchObject([{ body: 'logins.reconnectBody' }]);
  expect(h.said).toEqual(['statusActive']);
});

it('a refused renewal leaves everything as it is and says why', async () => {
  h.status = several(login('a', 'token_invalid'));
  h.connectAnswer = { ok: false, body: { error: 'invalid_choice' } };
  await (await hook()).reconnect();
  expect(h.sent).toEqual([LOGIN]);
  expect(h.said).toEqual(['logins.errors.lost']);
});

it('with one login it disconnects first, as the server needs then, and names no login', async () => {
  h.status = { enabled: true, appId: '1', loginConfigId: '2', connection: login('a', 'token_invalid') };
  h.connectAnswer = { ok: true, body: { connection: login('a', 'pending') } };
  const meta = await hook();
  expect([meta.logins, meta.multi]).toEqual([null, false]);
  await meta.reconnect();
  expect(h.sent).toEqual(['DELETE /api/meta-ads/connection', LOGIN]);
  h.sent = [];
  await meta.saveCapi({ capiEnabled: true });
  await meta.disconnect();
  expect(h.sent).toEqual(['PATCH /api/meta-ads/connection {"capiEnabled":true}', 'DELETE /api/meta-ads/connection']);
  expect(h.asked.at(-1)).toMatchObject({ title: 'disconnectConfirm' });
});

it('a login still being connected comes last, its choices are read, and ending or saving names the login', async () => {
  h.status = several(login('a', 'active'), login('new', 'pending'));
  const meta = await hook();
  expect([meta.pending, meta.connection?.id]).toEqual([true, 'a']);
  expect(h.sent).toEqual(['GET /api/meta-ads/connect/choices']);
  h.sent = [];
  await meta.disconnect(meta.logins![1]);
  await meta.saveCapi({ capiEnabled: true }, 'a');
  expect(h.sent).toEqual(['DELETE /api/meta-ads/connection?connectionId=new', 'PATCH /api/meta-ads/connection?connectionId=a {"capiEnabled":true}']);
});

it('says whose login Facebook gave', () => {
  expect([loginOutcome('a', { id: 'a', status: 'active' }), loginOutcome('a', { id: 'b', status: 'active' }), loginOutcome('a', { id: 'n', status: 'pending' }),
    loginOutcome(null, { id: 'n', status: 'pending' }), loginOutcome(null, { id: 'a', status: 'active' })]).toEqual(['renewed', 'otherRenewed', 'otherNew', 'new', 'otherRenewed']);
});

it('asks before a connected login ends, with what stops; an unfinished one stops nothing', () => {
  const t = (key: string) => key;
  expect(disconnectQuestion({ status: 'active', adAccountName: 'A', adAccountId: '1' }, t)).toEqual({ title: 'logins.disconnectConfirm', body: 'logins.disconnectBody' });
  expect(disconnectQuestion({ status: 'pending', adAccountName: null, adAccountId: null }, t)).toEqual({ title: 'logins.disconnectConfirm' });
});
