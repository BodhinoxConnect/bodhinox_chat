import { describe, expect, it } from 'vitest';
import { salesforceConfig, salesforceStatus } from './config';
import { instanceOrigin, isFieldName, isIdOf, isLoginHost, orgIdOf, orgLabel, originOfLabel, salesforceHostAllowed } from './hosts';

const ON = { CRM_SALESFORCE_ENABLED: 'true', CRM_SALESFORCE_CLIENT_ID: 'id', CRM_SALESFORCE_CLIENT_SECRET: 'secret', APP_URL: 'https://app.test/' };

describe('Salesforce switch and settings', () => {
  it.each(['TRUE', '1', ' true', '', undefined])('%j does not turn it on', (value) => {
    expect(salesforceStatus({ ...ON, CRM_SALESFORCE_ENABLED: value })).toEqual({ enabled: false, reason: 'flag_off' });
  });
  it('needs both client values and takes another redirect address', () => {
    expect(salesforceStatus(ON)).toEqual({ enabled: true });
    expect(salesforceConfig(ON)?.redirectUri).toBe('https://app.test/api/integrations/crm/salesforce/callback');
    expect(salesforceConfig({ ...ON, CRM_SALESFORCE_REDIRECT_URI: 'https://other.test/cb' })?.redirectUri).toBe('https://other.test/cb');
    for (const key of ['CRM_SALESFORCE_CLIENT_ID', 'CRM_SALESFORCE_CLIENT_SECRET'])
      expect(salesforceStatus({ ...ON, [key]: ' ' }), key).toEqual({ enabled: false, reason: 'not_configured' });
  });
});

describe('Salesforce addresses', () => {
  const GOOD = ['acme.my.salesforce.com', 'acme--uat.sandbox.my.salesforce.com', 'acme-dev-ed.develop.my.salesforce.com'];
  const BAD = ['my.salesforce.com', 'evilmy.salesforce.com', 'x.my.salesforce.com.evil.test', 'acme.force.com', 'acme.lightning.force.com', 'na1.salesforce.com',
    'salesforce.com', 'localhost', '127.0.0.1', '169.254.169.254', '[::1]', '-a.my.salesforce.com', 'a.b.c.d.my.salesforce.com', 'a.my.salesforce.com.', 'a\n.my.salesforce.com'];
  it.each(GOOD)('accepts %s', (host) => {
    expect(salesforceHostAllowed(host)).toBe(true);
    expect(instanceOrigin(`https://${host}`)).toBe(`https://${host}`);
    expect(instanceOrigin(`https://${host}/`)).toBe(`https://${host}`);
    expect(originOfLabel(orgLabel(`https://${host}`))).toBe(`https://${host}`);
  });
  it.each(BAD)('refuses %j', (host) => {
    expect(salesforceHostAllowed(host)).toBe(false);
    expect(instanceOrigin(`https://${host}`)).toBeNull();
  });
  it.each(['http://acme.my.salesforce.com', 'https://acme.my.salesforce.com:8443', 'https://acme.my.salesforce.com:443', 'https://u:p@acme.my.salesforce.com',
    'https://evil.test@acme.my.salesforce.com', 'https://acme.my.salesforce.com/path', 'https://acme.my.salesforce.com?x', 'https://acme.my.salesforce.com#x',
    'https://evil.test/.my.salesforce.com', 'https://evil.test\\.my.salesforce.com', 'https://login.salesforce.com', 'https://test.salesforce.com', 'acme.my.salesforce.com', '', null, 5])(
    'refuses %j as the customer address', (raw) => { expect(instanceOrigin(raw)).toBeNull(); });
  it('a login host is allowed for signing in only', () => {
    expect(isLoginHost('login.salesforce.com') && isLoginHost('test.salesforce.com')).toBe(true);
    expect(isLoginHost('acme.my.salesforce.com') || isLoginHost(undefined)).toBe(false);
    for (const label of ['a/b', 'evil.test/x', '', 'a@b', 'javascript:1']) expect(originOfLabel(label), label).toBeNull();
  });
});

describe('Salesforce ids and names', () => {
  const tail = 'A00000123456';
  it('checks the length, the characters and the kind', () => {
    expect(isIdOf('lead', `00Q${tail}`) && isIdOf('lead', `00Q${tail}AA1`) && isIdOf('contact', `003${tail}`) && isIdOf('task', `00T${tail}`)).toBe(true);
    for (const id of [`003${tail}`, `00Q${tail}A`, `00Q${tail}AA12`, '00Q/../../evil00', '', null, 12]) expect(isIdOf('lead', id), String(id)).toBe(false);
  });
  it('reads the organisation and makes both of its forms the same', () => {
    const user = `005${tail}`;
    expect(orgIdOf(`https://login.salesforce.com/id/00D${tail}AAM/${user}`)).toBe(`00D${tail}`);
    expect(orgIdOf(`https://acme.my.salesforce.com/id/00D${tail}/${user}`)).toBe(`00D${tail}`);
    for (const raw of [`https://evil.test/id/00D${tail}/${user}`, `http://login.salesforce.com/id/00D${tail}/${user}`, `https://login.salesforce.com/id/005${tail}/${user}`,
      `https://login.salesforce.com/id/00D${tail}/${user}?x`, `https://login.salesforce.com/id/00D${tail}`, undefined]) expect(orgIdOf(raw), String(raw)).toBeNull();
  });
  it('accepts API names only', () => {
    expect(isFieldName('Size__c') && isFieldName('ns__Size__c')).toBe(true);
    for (const name of ['1a', 'a b', 'a,b', 'a&b', '', 'a'.repeat(81), null]) expect(isFieldName(name), String(name)).toBe(false);
  });
});
