// v1.2-w4: the committed loader is exactly a fresh build of src/widget-loader, small, and free of
// eval, innerHTML and cookies. Rebuild with `npm run build:widget`.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const { buildWidget, gzipSize, GZIP_BUDGET, OUT } = require('../../scripts/build-widget.cjs') as {
  buildWidget(): Promise<string>; gzipSize(text: string): number; GZIP_BUDGET: number; OUT: string;
};

const committed = () => readFileSync(OUT, 'utf8').replace(/\r\n/g, '\n').replace(/\n+$/, '');

describe('public/widget/v1.js', () => {
  it('equals a fresh build', async () => {
    expect(committed()).toBe(await buildWidget());
  }, 30_000);

  it('stays under 6 KB gzipped', () => {
    expect(GZIP_BUDGET).toBe(6144);
    expect(gzipSize(committed())).toBeLessThan(GZIP_BUDGET);
  });

  it.each(['eval(', 'new Function', 'innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.cookie', 'document.write'])('never contains %s', (needle) => {
    expect(committed()).not.toContain(needle);
  });
});
