import { describe, expect, it } from 'vitest';
import { appEnv, assertEnvironmentDatabaseUrl, isStaging, stagingAllowedRecipients } from './app-env';

describe('appEnv', () => {
  it('unset, empty or production = production', () => {
    for (const APP_ENV of [undefined, '', '  ', 'production']) expect(appEnv({ APP_ENV })).toBe('production');
    expect(isStaging({})).toBe(false);
  });
  it('anything else = staging (a typo fails closed)', () => {
    for (const APP_ENV of ['staging', 'Staging', 'stage', 'prod', 'Production']) expect(appEnv({ APP_ENV })).toBe('staging');
  });
});

describe('stagingAllowedRecipients', () => {
  it('parses phones, emails, domains, Instagram ids, comment replies and exact ids', () => {
    const list = stagingAllowedRecipients({ STAGING_ALLOWED_RECIPIENTS: ' +91 98765-43210 , QA@Example.test, @team.example.test, ig:1784, msgr:2468, ig:comments, US.13491208655302741918 ,,' });
    expect([...list.phones]).toEqual(['919876543210']);
    expect([...list.emails]).toEqual(['qa@example.test']);
    expect([...list.domains]).toEqual(['team.example.test']);
    expect([...list.instagram]).toEqual(['1784']);
    expect([...list.messenger]).toEqual(['2468']);
    expect(list.instagramComments).toBe(true);
    expect([...list.exact]).toEqual(['US.13491208655302741918']);
  });
  it('empty = nothing allowed', () => {
    const list = stagingAllowedRecipients({});
    expect([list.phones.size, list.emails.size, list.domains.size, list.instagram.size, list.exact.size]).toEqual([0, 0, 0, 0, 0]);
    expect(list.instagramComments).toBe(false);
  });
});

describe('assertEnvironmentDatabaseUrl', () => {
  const url = new URL('postgresql://u:p@prod.proxy.rlwy.net:41234/railway');
  it('is a no-op in production', () => {
    expect(() => assertEnvironmentDatabaseUrl('DATABASE_URL', url, { PRODUCTION_DATABASE_HOSTS: 'prod.proxy.rlwy.net' })).not.toThrow();
    expect(() => assertEnvironmentDatabaseUrl('DATABASE_URL', url, {})).not.toThrow();
  });
  it('staging requires PRODUCTION_DATABASE_HOSTS', () => {
    expect(() => assertEnvironmentDatabaseUrl('DATABASE_URL', url, { APP_ENV: 'staging' })).toThrow('PRODUCTION_DATABASE_HOSTS must be set when APP_ENV is staging');
  });
  it('staging refuses a host or host:port match, without naming the host', () => {
    for (const hosts of ['PROD.proxy.rlwy.net', 'other.example, prod.proxy.rlwy.net:41234']) {
      let message = '';
      try { assertEnvironmentDatabaseUrl('WORKER_DATABASE_URL', url, { APP_ENV: 'staging', PRODUCTION_DATABASE_HOSTS: hosts }); } catch (e) { message = (e as Error).message; }
      expect(message).toBe('WORKER_DATABASE_URL points at a production database host');
      expect(message).not.toContain('rlwy');
    }
  });
  it('staging passes another host, or the same host on another port', () => {
    expect(() => assertEnvironmentDatabaseUrl('DATABASE_URL', url, { APP_ENV: 'staging', PRODUCTION_DATABASE_HOSTS: 'prod.proxy.rlwy.net:5432' })).not.toThrow();
    expect(() => assertEnvironmentDatabaseUrl('DATABASE_URL', new URL('postgresql://u@staging.internal/db'), { APP_ENV: 'staging', PRODUCTION_DATABASE_HOSTS: 'prod.proxy.rlwy.net' })).not.toThrow();
  });
});
