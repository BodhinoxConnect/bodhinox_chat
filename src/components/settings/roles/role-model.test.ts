import { describe, expect, it } from 'vitest';
import { AREA_LEVELS, levelFor, PERMISSION_AREAS } from '@/lib/auth/custom-roles';
import { AREAS } from '@/lib/auth/route-areas';
import { FEATURE_AREAS, LEVELS, levelOf, levelsFor, roleBody, sendRole } from './role-model';

describe('role model', () => {
  it('follows the server: the area of each feature, the levels, and an area nobody chose', () => {
    expect(FEATURE_AREAS).toEqual(PERMISSION_AREAS);
    expect(LEVELS).toEqual(AREA_LEVELS);
    for (const base of ['admin', 'agent', 'viewer'] as const)
      for (const level of [undefined, ...AREA_LEVELS]) {
        const access = level ? { shop: level } : {};
        expect(levelOf({ base_role: base, access }, 'shop')).toBe(levelFor({ baseRole: base, access }, 'shop') ?? 'none');
      }
  });

  it('offers no level above the base role', () => {
    expect(levelsFor('viewer')).toEqual(['none', 'viewer']);
    expect(levelsFor('agent')).toEqual(['none', 'viewer', 'agent']);
    expect(levelsFor('admin')).toEqual(['none', 'viewer', 'agent', 'admin']);
  });

  it('sends every area, the base role only for a new role, and keeps a feature the screen does not list', () => {
    const draft = { name: ' Sales ', base_role: 'agent' as const, access: { ads: 'admin' as const }, restricted: ['calls.use'] };
    const body = roleBody(draft, false);
    expect(Object.keys(body.access)).toEqual([...AREAS]);
    expect(body).toMatchObject({ name: 'Sales', access: { ads: 'agent' }, restricted: ['calls.use'] });
    expect(body).not.toHaveProperty('base_role');
    expect(roleBody(draft, true)).toMatchObject({ base_role: 'agent' });
  });

  it('reads a refusal of the server by its code', async () => {
    const answer = (status: number, body: unknown) => sendRole(async () => Response.json(body, { status }));
    expect(await answer(409, { error: { message: 'x', code: 'name_taken' } })).toEqual({ ok: false, code: 'name_taken' });
    expect(await answer(429, { error: 'slow down' })).toEqual({ ok: false, code: 'too_fast' });
    expect(await answer(500, { error: { message: 'x', code: 'toString' } })).toEqual({ ok: false, code: 'failed' });
    expect(await sendRole(async () => { throw new Error('offline'); })).toEqual({ ok: false, code: 'failed' });
  });
});
