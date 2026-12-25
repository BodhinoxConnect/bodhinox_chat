// v1.2-w4: the committed loader is exactly a fresh build of src/widget-loader, small, and free of
// eval, innerHTML and cookies; v2.2-f: so is the pop-up script. Rebuild with `npm run build:widget`.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const { buildWidget, buildPopups, gzipSize, GZIP_BUDGET, POPUPS_GZIP_BUDGET, OUT, POPUPS_OUT } = require('../../scripts/build-widget.cjs') as {
  buildWidget(): Promise<string>; buildPopups(): Promise<string>; gzipSize(text: string): number;
  GZIP_BUDGET: number; POPUPS_GZIP_BUDGET: number; OUT: string; POPUPS_OUT: string;
};

describe.each([
  { name: 'v1.js', out: OUT, build: buildWidget, budget: GZIP_BUDGET, max: 6400 },
  { name: 'popups-v1.js', out: POPUPS_OUT, build: buildPopups, budget: POPUPS_GZIP_BUDGET, max: 5120 },
])('public/widget/$name', ({ out, build, budget, max }) => {
  const committed = () => readFileSync(out, 'utf8').replace(/\r\n/g, '\n').replace(/\n+$/, '');

  it('equals a fresh build', async () => {
    expect(committed()).toBe(await build());
  }, 30_000);

  it('stays under its gzipped size', () => {
    expect(budget).toBe(max);
    expect(gzipSize(committed())).toBeLessThan(budget);
  });

  it.each(['eval(', 'new Function', 'innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.cookie', 'document.write'])('never contains %s', (needle) => {
    expect(committed()).not.toContain(needle);
  });
});
