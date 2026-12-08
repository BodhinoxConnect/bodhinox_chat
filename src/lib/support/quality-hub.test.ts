// The page-to-module map for test cases (testing-team tickets spec §3): every row of the table, longest
// prefix wins, the query string is ignored, unknown pages get none; the shared vectors (module list and
// id pattern); and every first path segment of areas.ts ROUTE_MODULES has a row, so a new app section
// cannot be forgotten.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { commonModules, PAGE_MODULES, QUALITY_HUB_MODULES, qualityHubModules, TEST_CASE_ID } from './quality-hub';

const vectors = JSON.parse(readFileSync(join(process.cwd(), 'docs/support-link/test-vectors.json'), 'utf8')) as {
  quality_hub_modules: string[]; test_case_ids: { valid: string[]; invalid: string[] };
};

describe('qualityHubModules', () => {
  it.each([
    ['/dashboard', ['getting-started']], ['/notifications', ['getting-started']], ['/workspaces/new', ['getting-started']],
    ['/inbox', ['inbox']], ['/whatsapp/inbox', ['inbox']], ['/instagram/inbox', ['inbox', 'instagram']],
    ['/contacts/123', ['contacts']], ['/automation', ['automation']], ['/automations/x', ['automation']],
    ['/flows', ['automation']], ['/sequences', ['automation']], ['/templates', ['templates']],
    ['/broadcasts', ['campaigns', 'templates']], ['/agents', ['ai']], ['/forms', ['forms']], ['/appointments', ['appointments']],
    ['/pipelines', ['sales']], ['/commerce/payments', ['payments']], ['/commerce/payments/links', ['payments']],
    ['/commerce/catalogue', ['store']], ['/commerce', ['store']], ['/instagram', ['instagram']], ['/instagram/comments', ['instagram']],
    ['/ads', ['instagram']], ['/analytics', ['analytics']], ['/reports', ['analytics']],
    ['/settings', ['settings', 'team-roles', 'whatsapp-setup', 'ai', 'getting-started']],
    ['/whatsapp', ['whatsapp-setup']], ['/whatsapp/numbers', ['whatsapp-setup']],
    ['/support', []], ['/platform/tickets', []], ['/somewhere-else', []], ['/', []],
  ])('%s', (path, expected) => {
    expect(qualityHubModules(path)).toEqual(expected);
  });

  it('ignores the query string and hash, and a trailing slash', () => {
    expect(qualityHubModules('/settings?tab=members')).toEqual(qualityHubModules('/settings'));
    expect(qualityHubModules('/inbox/#x')).toEqual(['inbox']);
  });

  it('matches whole segments only', () => {
    expect(qualityHubModules('/formsx')).toEqual([]);
    expect(qualityHubModules('/commerce/paymentsx')).toEqual(['store']);
  });

  it('gives the modules every page shares', () => {
    expect(commonModules(['/broadcasts', '/templates'])).toEqual(['templates']);
    expect(commonModules(['/inbox', '/contacts'])).toEqual([]);
    expect(commonModules([])).toEqual([]);
  });
});

describe('shared contract', () => {
  it('uses exactly the 17 Quality Hub modules of the vectors', () => {
    expect(Object.keys(QUALITY_HUB_MODULES).sort()).toEqual([...vectors.quality_hub_modules].sort());
    for (const list of Object.values(PAGE_MODULES)) for (const m of list) expect(vectors.quality_hub_modules).toContain(m);
  });

  it('checks test case ids with the shared pattern', () => {
    for (const id of vectors.test_case_ids.valid) expect(TEST_CASE_ID.test(id), id).toBe(true);
    for (const id of vectors.test_case_ids.invalid) expect(TEST_CASE_ID.test(id), id).toBe(false);
  });

  it('has a row for every first path segment in areas.ts ROUTE_MODULES', () => {
    const source = readFileSync(join(process.cwd(), 'src/lib/support/areas.ts'), 'utf8');
    const block = source.match(/const ROUTE_MODULES[^{]*\{([\s\S]*?)\n\};/)?.[1] ?? '';
    const segments = [...block.matchAll(/^\s*"?([a-z-]+)"?\s*:/gm)].map((m) => m[1]);
    expect(segments.length).toBeGreaterThan(10);
    for (const s of segments) expect(Object.keys(PAGE_MODULES), s).toContain(`/${s}`);
  });
});
