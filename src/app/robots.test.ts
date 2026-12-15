import { afterEach, describe, expect, it, vi } from 'vitest';
import robots from './robots';

afterEach(() => { vi.unstubAllEnvs(); });

describe('robots.txt', () => {
  it('production (APP_ENV unset) keeps today\'s rules exactly', () => {
    vi.stubEnv('APP_ENV', '');
    const rules = robots();
    expect(rules).toEqual({ rules: { userAgent: '*', allow: '/', disallow: expect.any(Array) } });
    const disallow = (rules.rules as { disallow: string[] }).disallow;
    expect(disallow).toContain('/api/');
    expect(disallow).toContain('/s/*/checkout');
    expect(disallow).toHaveLength(38);
    vi.stubEnv('APP_ENV', 'production');
    expect(robots()).toEqual(rules);
  });

  it('staging disallows everything', () => {
    vi.stubEnv('APP_ENV', 'staging');
    expect(robots()).toEqual({ rules: { userAgent: '*', disallow: '/' } });
  });
});
