// v1.2-e: "not found" is only ever said when the read worked, because automation tools answer it by creating a contact.
import { beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ matches: {} as unknown, contact: {} as unknown }));
vi.mock('@/lib/auth/api-context', () => ({ requireApiKey: async () => ({ accountId: 'acc', db: { from: () => {
  const b = { select: () => b, eq: () => b, in: async () => h.matches, maybeSingle: async () => h.contact };
  return b;
} } }) }));
vi.mock('@/lib/api/v1/custom-fields', () => ({ readContactCustomFields: async () => ({}) }));
import { POST } from './route';

const row = { id: 'c1', phone: '+14155550123', name: 'Jane' }, down = { data: null, error: { message: 'down' } };
const lookup = () => POST(new Request('https://app.test/api/v1/contacts/lookup', { method: 'POST', body: JSON.stringify({ phone: row.phone }) }));

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  h.matches = { data: [row], error: null };
  h.contact = { data: row, error: null };
});

it('answers the contact, and 404 when nobody has the number', async () => {
  const found = await lookup();
  expect([found.status, (await found.json()).data.id]).toEqual([200, 'c1']);
  h.matches = { data: [], error: null };
  expect((await lookup()).status).toBe(404);
});

it.each(['matches', 'contact'] as const)('a failed read of the %s is 500, not 404', async (read) => {
  h[read] = down;
  expect((await lookup()).status).toBe(500);
});
