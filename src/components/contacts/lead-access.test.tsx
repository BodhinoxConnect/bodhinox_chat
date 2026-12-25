// The lead filter shows only to members the server lets use scores ('ai.assist' can be taken from a role).
// No DOM in the unit suite: the hook is called directly, with state kept by call order.
import { beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ cells: [] as unknown[], next: 0, effects: [] as (() => unknown)[] }));
vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  const useState = (initial: unknown) => {
    const i = h.next++;
    if (!(i in h.cells)) h.cells[i] = typeof initial === 'function' ? initial() : initial;
    return [h.cells[i], (value: unknown) => { h.cells[i] = typeof value === 'function' ? value(h.cells[i]) : value; }];
  };
  const useEffect = (run: () => unknown) => { h.effects.push(run); };
  return { ...actual, default: { ...actual, useEffect, useState }, useEffect, useState };
});
const net = vi.hoisted(() => ({ status: 200, role: true }));
vi.mock('@/hooks/use-can', () => ({ useCan: () => net.role }));
vi.mock('@/lib/auth/client', () => ({ authFetch: async () => Response.json({ assessments: {} }, { status: net.status }) }));

import { useLeadScores } from './lead-score-cell';

// eslint-disable-next-line react-hooks/rules-of-hooks -- called directly on purpose, on the mocked state above
const read = () => { h.next = 0; h.effects = []; return useLeadScores(['c1']); };
async function answered() {
  const before = read().allowed;
  h.effects.forEach((run) => run());
  await new Promise((done) => setTimeout(done));
  return [before, read().allowed];
}
beforeEach(() => { h.cells = []; net.status = 200; net.role = true; });

it('is offered once the server has answered, never before', async () => {
  expect(await answered()).toEqual([false, true]);
});
it('stays hidden from a role without ai.assist, and from viewers', async () => {
  net.status = 403;
  expect(await answered()).toEqual([false, false]);
  h.cells = [];
  Object.assign(net, { status: 200, role: false });
  expect(await answered()).toEqual([false, false]);
});
it('keeps the last answer when a later read fails, and goes away when the permission is taken', async () => {
  await answered();
  net.status = 500;
  expect(await answered()).toEqual([true, true]);
  net.status = 403;
  expect(await answered()).toEqual([true, false]);
});
