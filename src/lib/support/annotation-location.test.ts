// Khaga Support annotation location fields (support-link/v1): cleaned, never refused. Unknown keys and
// any value over its limit, off its pattern, or that looks like an email or phone number are dropped;
// routes become patterns; a message's annotations are kept within the 96,000-byte limit.
import { describe, expect, it } from 'vitest';
import { ANNOTATIONS_BUDGET, cleanDetails, clip, fitAnnotations, looksPersonal, routePattern, sourcePath, text } from './annotation-location';

const UUID = '3f0c2a1e-7b4d-4c5a-9e8f-1a2b3c4d5e6f';

describe('looksPersonal', () => {
  it('spots emails and phone numbers but not dates, times or short numbers', () => {
    expect(looksPersonal('write to priya@example.com')).toBe(true);
    expect(looksPersonal('call +91 98765 43210')).toBe(true);
    expect(looksPersonal('(415) 555-0134 ext')).toBe(true);
    expect(looksPersonal('2026-12-07T10:30:00Z')).toBe(false);
    expect(looksPersonal('Order 4411 at 10:30')).toBe(false);
  });
});

describe('text and clip', () => {
  it('folds to one line and drops what is too long; the browser shortens instead', () => {
    expect(text(' a\n\tb\u0007 c ', 10)).toBe('a b c');
    expect(text('x'.repeat(61), 60)).toBeNull();
    expect(clip('x'.repeat(61), 60)).toHaveLength(60);
    expect(text(clip('x'.repeat(200), 60), 60)).not.toBeNull();
  });
});

describe('routePattern', () => {
  it('replaces UUIDs and numbers, drops the query and the origin', () => {
    expect(routePattern(`/contacts/${UUID}?tab=notes#x`)).toBe('/contacts/[id]');
    expect(routePattern('/api/orders/1234/items')).toBe('/api/orders/[id]/items');
    expect(routePattern(`https://app.example.com/api/contacts/${UUID}/tags`)).toBe('/api/contacts/[id]/tags');
    expect(routePattern('/reports/shared/user@example.com')).toBeNull();
    expect(routePattern('contacts')).toBeNull();
  });
});

describe('sourcePath', () => {
  it('keeps file:line, path only', () => {
    expect(sourcePath('https://app.example.com/_next/static/chunks/app.js?v=3:120:7')).toBe('/_next/static/chunks/app.js:120:7');
    expect(sourcePath('src/app/page.tsx:12')).toBe('src/app/page.tsx:12');
    expect(sourcePath('has space.js:1')).toBeNull();
  });
});

const full = {
  location: {
    area: 'inbox.contact-sidebar.tags', crumbs: ['Bodhinox Connect', 'Inbox', 'Tags', '"Add tag" button'],
    files: ['src/components/inbox/contact-sidebar.tsx'], route: `/inbox/${UUID}`,
    query: { tab: 'open', view: 'list' }, tab: 'Details', dialog: null,
  },
  locator: { testid: 'add-tag', areaPath: '[data-support-area="inbox.contact-sidebar.tags"] > button', role: 'button', name: 'Add tag' },
  page: { build: 'ABCDEF1234', theme: 'dark', locale: 'en', device: 'desktop', role: 'owner' },
  errors: [
    { type: 'console', at: '2026-12-07T10:00:00Z', name: 'TypeError', source: '/_next/static/chunks/a.js:10' },
    { type: 'network', at: '2026-12-07T10:00:01Z', method: 'POST', route: `/api/contacts/${UUID}/tags`, status: 500 },
  ],
  report: { kind: 'bug', did: 'Adding a tag', expected: 'The tag shows', happened: 'Nothing' },
};

describe('cleanDetails', () => {
  it('keeps a well-formed set as it is (routes patterned, sha lower-cased)', () => {
    const out = cleanDetails(full);
    expect(out.location).toEqual({ ...full.location, route: '/inbox/[id]' });
    expect(out.locator).toEqual(full.locator);
    expect(out.page).toEqual({ ...full.page, build: 'abcdef1234' });
    expect(out.errors).toEqual([
      { type: 'console', at: '2026-12-07T10:00:00.000Z', name: 'TypeError', source: '/_next/static/chunks/a.js:10' },
      { type: 'network', at: '2026-12-07T10:00:01.000Z', method: 'POST', route: '/api/contacts/[id]/tags', status: 500 },
    ]);
    expect(out.report).toEqual(full.report);
  });

  it('is empty for an old note without the fields', () => {
    expect(cleanDetails({})).toEqual({});
  });

  it('drops unknown keys and bad values without refusing the rest', () => {
    const out = cleanDetails({
      location: { ...full.location, secret: 'x', area: 'Bad Area', crumbs: ['ok', 'x'.repeat(61), 'mail me@x.io', 7],
        files: ['src/a.tsx', '../etc/passwd', 'src/../x.ts', 'src/a.tsx'], query: { tab: 'open', id: 'x', filter: UUID, status: '12345', kind: 'a@b.co' },
        tab: 'x'.repeat(61), dialog: 'Call +44 20 7946 0958' },
      locator: { testid: 'row-1 2', areaPath: 'div > span', role: 'button', name: 'x'.repeat(81), extra: 1 },
      page: { build: 'nothex!', theme: 'blue', locale: 'en-GB', device: 'watch', role: 'owner' },
      errors: [{ type: 'console', at: 'yesterday', name: 'E' }, { type: 'network', at: '2026-12-07T10:00:00Z', method: 'TRACE', route: '/x', status: 500 },
        { type: 'network', at: '2026-12-07T10:00:00Z', method: 'GET', route: '/x', status: 700 }, { type: 'other' }],
      report: { kind: 'rant', did: 'x'.repeat(501), expected: 'reach me at me@example.com', happened: 'It broke', more: 'x' },
      somethingElse: { a: 1 },
    });
    expect(out.location).toEqual({ area: null, crumbs: ['ok'], files: ['src/a.tsx'], route: '/inbox/[id]', query: { tab: 'open' }, tab: null, dialog: null });
    expect(out.locator).toEqual({ testid: null, areaPath: 'div > span', role: 'button', name: null });
    expect(out.page).toEqual({ build: null, theme: null, locale: 'en-GB', device: null, role: 'owner' });
    expect(out.errors).toBeUndefined();
    expect(out.report).toEqual({ kind: null, did: null, expected: null, happened: 'It broke' });
    expect(out).not.toHaveProperty('somethingElse');
  });

  it('keeps the last 10 errors', () => {
    const errors = Array.from({ length: 14 }, (_, i) => ({ type: 'network', at: `2026-12-07T10:00:${String(i).padStart(2, '0')}Z`, method: 'GET', route: '/api/x', status: 500 + i }));
    const out = cleanDetails({ errors });
    expect(out.errors).toHaveLength(10);
    expect(out.errors![0]).toMatchObject({ status: 504 });
  });
});

describe('fitAnnotations', () => {
  const note = (i: number) => ({ id: String(i), note: 'n', ...cleanDetails(full) });
  it('keeps everything when it fits', () => {
    const list = Array.from({ length: 20 }, (_, i) => note(i));
    expect(fitAnnotations(list)).toBe(list);
  });

  it('drops location fields, errors first, until 20 large notes fit', () => {
    const big = Array.from({ length: 20 }, (_, i) => ({ ...note(i), note: 'é'.repeat(1000), errors: Array.from({ length: 10 }, () => full.errors[0]),
      report: { kind: 'bug' as const, did: 'd'.repeat(500), expected: 'e'.repeat(500), happened: 'h'.repeat(500) } }));
    const fitted = fitAnnotations(big)!;
    expect(new TextEncoder().encode(JSON.stringify(fitted)).length).toBeLessThanOrEqual(ANNOTATIONS_BUDGET);
    expect(fitted[0]).not.toHaveProperty('errors');
    expect(fitted[0].note).toHaveLength(1000);
  });

  it('is null when even the plain notes are over', () => {
    expect(fitAnnotations([{ note: 'x'.repeat(100) }], 50)).toBeNull();
  });
});
