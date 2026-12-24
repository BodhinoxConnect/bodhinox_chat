import { describe, expect, it } from 'vitest';
import { isLeadSquaredHost, leadSquaredStatus, parseLeadSquaredHost } from './config';

const HOSTS = ['api', 'api-us11', 'api-in21', 'api-in22', 'api-me61', 'api-ir31', 'api-ca12'].map((name) => `${name}.leadsquared.com`);

describe('LeadSquared settings', () => {
  it.each(HOSTS)('knows %s, also as it is copied from the documents', (host) => {
    expect(isLeadSquaredHost(host)).toBe(true);
    for (const text of [host, ` ${host.toUpperCase()} `, `https://${host}`, `https://${host}/`, `${host}/v2`, `https://${host}/v2/`]) expect(parseLeadSquaredHost(text), text).toBe(host);
  });
  it.each([
    '', 'http://api-in21.leadsquared.com', 'https://https://api-in21.leadsquared.com', 'api-in21.leadsquared.com:8443', 'api-in21.leadsquared.com:443', 'me@api-in21.leadsquared.com',
    'api-in21.leadsquared.com@evil.test', 'api-in21.leadsquared.com/other', 'api-in21.leadsquared.com/v2/x', 'api-in21.leadsquared.com?x=1', 'api-in21.leadsquared.com#x', '10.0.0.1',
    'api.leadsquared.com.evil.test', 'evil-api.leadsquared.com', 'leadsquared.com', 'in21.leadsquared.com', 'api-zz99.leadsquared.com', 'api-in21.leadsquared.com\nevil.test', 'api-in21.leadsquared.com.',
  ])('refuses %j', (text) => {
    expect(parseLeadSquaredHost(text)).toBeNull();
    expect(isLeadSquaredHost(text)).toBe(false);
  });
  it('is on with exactly true and needs nothing else', () => {
    expect(leadSquaredStatus({ CRM_LEADSQUARED_ENABLED: 'true' })).toEqual({ enabled: true });
    for (const value of ['TRUE', '1', 'yes', ' true', 'true ', '', undefined])
      expect(leadSquaredStatus({ CRM_LEADSQUARED_ENABLED: value }), String(value)).toEqual({ enabled: false, reason: 'flag_off' });
  });
});
