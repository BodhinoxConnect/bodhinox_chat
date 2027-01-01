// Backlog 290: every /api/v1 route that is not a read is named with the level it needs; one that is not named is closed.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { levelRefusal, ROUTE_LEVELS } from './access-level';

const ROOT = join(process.cwd(), 'src/app/api/v1');
const routes = readdirSync(ROOT, { recursive: true, encoding: 'utf8' }).filter((f) => /(^|[\\/])route\.ts$/.test(f)).flatMap((file) =>
  [...readFileSync(join(ROOT, file), 'utf8').matchAll(/^export const (\w+) = withApiLog\('([^']+)'/gm)].map((m) => `${m[1]} ${m[2]}`));
const allowed = (level: string) => Object.keys(ROUTE_LEVELS).filter((route) => {
  const [method, path] = route.split(' ');
  return levelRefusal(level, method, path.replace(/:\w+/g, 'abc')) === null;
});

describe('access levels of API keys', () => {
  it('names exactly the routes that are not a read', () => {
    expect(routes.length).toBeGreaterThan(40);
    expect(Object.keys(ROUTE_LEVELS).sort()).toEqual(routes.filter((route) => !route.startsWith('GET ')).sort());
  });
  it('each level may do what the one below may, and read sends and changes nothing', () => {
    expect(allowed('read').sort()).toEqual(['POST /api/v1/contacts/lookup', 'POST /api/v1/token']);
    expect(allowed('prepare')).toEqual(expect.arrayContaining(allowed('read')));
    expect(allowed('send')).toEqual(expect.arrayContaining(allowed('prepare')));
    for (const route of ['POST /api/v1/messages', 'POST /api/v1/conversations/:id/messages', 'POST /api/v1/broadcasts', 'PATCH /api/v1/contacts/:id', 'POST /api/v1/contacts/:id/tags'])
      expect(allowed('prepare')).not.toContain(route);
    expect(Object.keys(ROUTE_LEVELS).filter((route) => !allowed('send').includes(route)).sort()).toEqual(
      ['POST /api/v1/broadcasts/:id/recipients', 'POST /api/v1/calls/permissions/request', 'POST /api/v1/contacts/:id/flows']);
  });
  it('closes what it does not know: a new route, an odd path, an unknown level', () => {
    for (const path of ['/api/v1/new', '/api/v1/%6Dessages', '/api/v1/messages/x/y']) expect(levelRefusal('send', 'POST', path)).not.toBeNull();
    expect(levelRefusal('admin', 'POST', '/api/v1/contacts/lookup')).not.toBeNull();
    expect(levelRefusal('admin', 'GET', '/api/v1/contacts')).toBeNull();
    expect(levelRefusal('read', 'HEAD', '/api/v1/contacts')).toBeNull();
  });
});
