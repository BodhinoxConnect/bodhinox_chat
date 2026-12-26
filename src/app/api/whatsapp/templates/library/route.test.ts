import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('@/lib/data/server', () => ({ createClient: async () => ({ auth: { getUser: async () => ({ data: { user: { id: 'u' } } }) } }) }));
import { GET } from './route';

const get = async (query = '') => (await GET(new Request(`http://localhost/api/whatsapp/templates/library${query}`))).json();
beforeEach(() => vi.stubEnv('TEMPLATE_ORGANISE_ENABLED', 'true'));
afterEach(() => vi.unstubAllEnvs());

it('ignores ?wording and lists no wordings while the switch is off', async () => {
  vi.stubEnv('TEMPLATE_ORGANISE_ENABLED', '');
  const plain = await get();
  expect(Object.keys(plain)).toEqual(['language', 'templates']);
  expect(await get('?wording=hi')).toEqual(plain);
});

it('answers Hindi messages under the screen\'s own titles while it is on', async () => {
  const plain = await get();
  expect(plain.wordings).toEqual(['default', 'hi']);
  const hindi = await get('?wording=hi');
  expect(hindi.language).toBe('hi');
  expect(hindi.templates).toHaveLength(plain.templates.length);
  hindi.templates.forEach((entry: { title: string; body_text: string }, i: number) => {
    expect(entry.title).toBe(plain.templates[i].title);
    expect(entry.body_text).toMatch(/[\u0900-\u097F]/);
  });
  expect(await get('?wording=other')).toEqual(plain);
});
