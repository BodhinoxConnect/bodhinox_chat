import { describe, expect, it } from 'vitest';
import { hubspotConfig, hubspotStatus } from './hubspot/config';
import { CRM_PROVIDERS } from './providers';
import { crmAdapter } from './registry';

const ON = { CRM_HUBSPOT_ENABLED: 'true', CRM_HUBSPOT_CLIENT_ID: 'id', CRM_HUBSPOT_CLIENT_SECRET: 'secret', APP_URL: 'https://app.test/' };

describe('CRM switches', () => {
  it.each(['TRUE', '1', 'yes', ' true', 'true ', '', undefined])('%j does not turn HubSpot on', (value) => {
    expect(hubspotStatus({ ...ON, CRM_HUBSPOT_ENABLED: value })).toEqual({ enabled: false, reason: 'flag_off' });
  });
  it('is on with exactly true and both client values', () => {
    expect(hubspotStatus(ON)).toEqual({ enabled: true });
    expect(hubspotConfig(ON)?.redirectUri).toBe('https://app.test/api/integrations/crm/hubspot/callback');
    expect(hubspotConfig({ ...ON, CRM_HUBSPOT_REDIRECT_URI: 'https://other.test/cb' })?.redirectUri).toBe('https://other.test/cb');
  });
  it.each(['CRM_HUBSPOT_CLIENT_ID', 'CRM_HUBSPOT_CLIENT_SECRET'])('says not_configured without %s', (key) => {
    expect(hubspotStatus({ ...ON, [key]: ' ' })).toEqual({ enabled: false, reason: 'not_configured' });
  });
  it('keeps the CRMs that are not built yet unavailable even with their switch on', () => {
    for (const provider of CRM_PROVIDERS.filter((p) => p !== 'hubspot' && p !== 'zoho' && p !== 'salesforce' && p !== 'leadsquared'))
      expect(crmAdapter(provider).status({ [`CRM_${provider.toUpperCase()}_ENABLED`]: 'true' }).enabled, provider).toBe(false);
  });
});
