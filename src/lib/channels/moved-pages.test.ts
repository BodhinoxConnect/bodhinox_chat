import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { MOVED_PAGES, movedPageTarget } from './moved-pages';

const rows = Object.entries(MOVED_PAGES);

describe('moved dashboard pages', () => {
  it.each(rows)('%s has its target', (from, to) => {
    expect(movedPageTarget(from)).toBe(to);
  });

  it('matches the exact path only', () => {
    const near = rows.flatMap(([from]) => [`${from}/`, from.toUpperCase(), `${from}/new`]);
    for (const path of ['', '/', '/inbox', ...near, '__proto__', 'constructor', 'toString', '/__proto__'])
      expect(movedPageTarget(path), path).toBeNull();
  });

  it.each(rows)('%s goes to a fixed in-app address that does not redirect again', (_from, to) => {
    expect(to).toMatch(/^\/automation(\/basic)?\?channel=(whatsapp|instagram)$/);
    const url = new URL(to, 'https://crm.test');
    expect(url.origin).toBe('https://crm.test');
    expect(movedPageTarget(url.pathname)).toBeNull();
  });

  it.each(rows)('%s still has its fallback page', (from) => {
    expect(existsSync(`src/app/(dashboard)${from}/page.tsx`)).toBe(true);
  });
});
