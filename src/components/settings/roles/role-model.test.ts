import { describe, expect, it } from 'vitest';
import { AREA_LEVELS, levelFor, PERMISSION_AREAS } from '@/lib/auth/custom-roles';
import { AREAS } from '@/lib/auth/route-areas';
import { FEATURE_PERMISSIONS } from '@/lib/auth/permissions';
import { FEATURE_AREAS, LEVELS, levelOf, levelsFor, roleBody, roleChange, sendRole, type PermissionsView, type RoleDraft } from './role-model';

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

  it('names every feature a change takes away or gives, also when the level of its area changes the other way', () => {
    const permissions = Object.entries(FEATURE_PERMISSIONS).map(([key, minimum_role]) => ({ key, minimum_role }));
    const view = { permissions, roles: [], editable_roles: [], matrix: {} } as unknown as PermissionsView;
    const role = (access: RoleDraft['access'], ...restricted: string[]): RoleDraft => ({ name: 'Shop', base_role: 'admin', access, restricted });
    const change = (before: RoleDraft, after: RoleDraft) => roleChange(before, after, view);
    const nothing = { lost: [], lowered: [], raised: [], featuresLost: [], featuresGained: [], forgets: false };
    expect(change(role({ shop: 'agent' }), role({ shop: 'agent' }))).toEqual(nothing);
    // The level stays: only the features are named.
    expect(change(role({ shop: 'admin' }), role({ shop: 'admin' }, 'commerce.refunds'))).toEqual({ ...nothing, featuresLost: ['commerce.refunds'] });
    expect(change(role({ shop: 'admin' }, 'commerce.refunds'), role({ shop: 'admin' }))).toEqual({ ...nothing, featuresGained: ['commerce.refunds'] });
    // Raised, and one feature taken away in the same save. What the new level brings is not repeated.
    expect(change(role({ shop: 'agent' }), role({ shop: 'admin' }, 'commerce.checkout'))).toEqual({ ...nothing, raised: ['shop'], featuresLost: ['commerce.checkout'] });
    // Lowered, and one feature given back in the same save.
    expect(change(role({ shop: 'admin' }, 'commerce.checkout'), role({ shop: 'agent' }))).toEqual({ ...nothing, lowered: ['shop'], featuresGained: ['commerce.checkout'] });
    expect(change(role({ shop: 'admin' }), role({ shop: 'none' }))).toEqual({ ...nothing, lost: ['shop'] });
    // Turned off by hand, and now too low for the feature: that choice is not kept.
    expect(change(role({ shop: 'admin' }, 'commerce.refunds'), role({ shop: 'agent' }, 'commerce.refunds'))).toEqual({ ...nothing, lowered: ['shop'], forgets: true });
  });

  it('reads a refusal of the server by its code', async () => {
    const answer = (status: number, body: unknown) => sendRole(async () => Response.json(body, { status }));
    expect(await answer(409, { error: { message: 'x', code: 'name_taken' } })).toEqual({ ok: false, code: 'name_taken' });
    expect(await answer(429, { error: 'slow down' })).toEqual({ ok: false, code: 'too_fast' });
    expect(await answer(500, { error: { message: 'x', code: 'toString' } })).toEqual({ ok: false, code: 'failed' });
    expect(await sendRole(async () => { throw new Error('offline'); })).toEqual({ ok: false, code: 'failed' });
  });
});
