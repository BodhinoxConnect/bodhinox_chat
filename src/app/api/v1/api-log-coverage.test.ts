// v1.3-o: every public API handler is wrapped by withApiLog under its own route template.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

const ROOT = join(process.cwd(), 'src/app/api/v1');
const files = readdirSync(ROOT, { recursive: true, encoding: 'utf8' }).map((f) => f.replaceAll('\\', '/')).filter((f) => /(^|\/)route\.ts$/.test(f));

it('finds the routes', () => { expect(files.length).toBeGreaterThanOrEqual(25); });

it.each(files)('%s', (file) => {
  const source = readFileSync(join(ROOT, file), 'utf8');
  const template = `/api/v1/${file.replace(/\/?route\.ts$/, '').replace(/\[(\w+)\]/g, ':$1')}`;
  const exported = [...source.matchAll(/^export (?:async )?(?:const|let|var|function) (GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/gm)].map((m) => m[1]);
  const wrapped = [...source.matchAll(/^export const (\w+) = withApiLog\('([^']+)', async function (\w+)\(/gm)].map((m) => [m[1], m[2], m[3]]);
  expect(exported.length).toBeGreaterThan(0);
  expect(wrapped).toEqual(exported.map((method) => [method, template, method]));
  // The log's own check on the route column.
  expect(template).toMatch(/^\/api\/v1[a-z0-9/:_-]*$/);
  expect(source).not.toMatch(/^export \{/m);
});
