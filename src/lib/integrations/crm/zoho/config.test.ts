import { describe, expect, it } from 'vitest';
import { crmUrlAllowed } from '../http';
import { dataCentreFromAccountsServer, ZOHO_DATA_CENTRES, zohoConfig, zohoHostAllowed, zohoStatus } from './config';

const ON = { CRM_ZOHO_ENABLED: 'true', CRM_ZOHO_CLIENT_ID: 'id', CRM_ZOHO_CLIENT_SECRET: 'secret', APP_URL: 'https://app.test/' };

describe('the Zoho switch', () => {
  it.each(['TRUE', '1', 'yes', ' true', 'true ', '', undefined])('%j does not turn it on', (value) => {
    expect(zohoStatus({ ...ON, CRM_ZOHO_ENABLED: value })).toEqual({ enabled: false, reason: 'flag_off' });
  });
  it('is on with exactly true and both client values', () => {
    expect(zohoStatus(ON)).toEqual({ enabled: true });
    expect(zohoConfig(ON)?.redirectUri).toBe('https://app.test/api/integrations/crm/zoho/callback');
    expect(zohoConfig({ ...ON, CRM_ZOHO_REDIRECT_URI: 'https://other.test/cb' })?.redirectUri).toBe('https://other.test/cb');
  });
  it.each(['CRM_ZOHO_CLIENT_ID', 'CRM_ZOHO_CLIENT_SECRET'])('says not_configured without %s', (key) => {
    expect(zohoStatus({ ...ON, [key]: ' ' })).toEqual({ enabled: false, reason: 'not_configured' });
  });
});

describe('data centres', () => {
  it.each([
    ['https://accounts.zoho.com', 'https://www.zohoapis.com'], ['https://accounts.zoho.eu', 'https://www.zohoapis.eu'],
    ['https://accounts.zoho.in', 'https://www.zohoapis.in'], ['https://accounts.zoho.com.au/', 'https://www.zohoapis.com.au'],
    ['https://accounts.zoho.jp', 'https://www.zohoapis.jp'], ['https://accounts.zoho.sa', 'https://www.zohoapis.sa'],
    ['https://accounts.zohocloud.ca', 'https://www.zohoapis.ca'],
  ])('%s uses %s', (accounts, api) => {
    expect(dataCentreFromAccountsServer(accounts).api).toBe(api);
    expect(crmUrlAllowed({ hostAllowed: zohoHostAllowed }, `${api}/crm/v8/org`)).toBe(true);
  });
  it.each(['http://accounts.zoho.com', 'https://accounts.zoho.com:8443', 'https://u:p@accounts.zoho.com', 'https://accounts.zoho.com/x', 'https://accounts.zoho.com//',
    'https://accounts.zoho.com?x=1', 'https://accounts.zoho.com#x', 'https://accounts.zoho.com.evil.test', 'https://evil-accounts.zoho.com',
    'https://accounts.zoho.com@evil.test', 'https://accounts.zoho.com.cn', 'https://www.zohoapis.com', 'https://127.0.0.1', 'accounts.zoho.com', '', null])(
    'refuses %j', (value) => {
      expect(() => dataCentreFromAccountsServer(value)).toThrow('unexpected_host');
    });
  it('calls only the accounts and API hosts', () => {
    for (const dc of ZOHO_DATA_CENTRES) expect(zohoHostAllowed(new URL(dc.web).hostname), dc.code).toBe(false);
    for (const name of ['crm.zoho.com', 'sandbox.zohoapis.com', 'developer.zohoapis.com', 'x.accounts.zoho.com', 'zoho.com', '']) expect(zohoHostAllowed(name), name).toBe(false);
  });
});
