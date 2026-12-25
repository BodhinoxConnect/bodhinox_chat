import { describe, expect, it } from 'vitest';
import { clientRouteTemplate, DASHBOARD_ROOTS } from './route-template';

describe('[v1.1-b] client route template', () => {
  it('never keeps the token or slug of a public page', () => {
    expect(clientRouteTemplate('/my-booking/AbC123tokenXYZ')).toBe('/my-booking/:id');
    expect(clientRouteTemplate('/unsubscribe/abcdefghijklmnop')).toBe('/unsubscribe/:id');
    expect(clientRouteTemplate('/join/invitecode')).toBe('/join/:id');
    expect(clientRouteTemplate('/s/acme-store/p/blue-shirt')).toBe('/s/:id/:id/:id');
    expect(clientRouteTemplate('/w/acme')).toBe('/w/:id');
    expect(clientRouteTemplate('/book/clinic/consult')).toBe('/book/:id/:id');
  });
  it('keeps dashboard route words and templates ids', () => {
    expect(clientRouteTemplate('/contacts/0b5d6f1e-5a43-4c55-9f5e-0e6f2d3a9a10')).toBe('/contacts/:id');
    expect(clientRouteTemplate('/settings/team')).toBe('/settings/team');
    expect(clientRouteTemplate('/whatsapp/inbox')).toBe('/whatsapp/inbox');
    expect(DASHBOARD_ROOTS.has('tickets')).toBe(true);
    expect(DASHBOARD_ROOTS.has('platform')).toBe(true);
  });
  it('uppercase, digits and over-long segments become :id; at most 6 segments; no query or hash', () => {
    expect(clientRouteTemplate('/settings/Team')).toBe('/settings/:id');
    expect(clientRouteTemplate('/settings/team2')).toBe('/settings/:id');
    expect(clientRouteTemplate(`/settings/${'a'.repeat(32)}`)).toBe('/settings/:id');
    expect(clientRouteTemplate('/Weird/x')).toBe('/:x/:id');
    expect(clientRouteTemplate('/settings/a/b/c/d/e/f/g/h')).toBe('/settings/a/b/c/d/e');
    expect(clientRouteTemplate('/settings/team?token=secret#x')).toBe('/settings/team');
    expect(clientRouteTemplate('/')).toBe('/');
    expect(clientRouteTemplate('')).toBe('/');
  });
});
