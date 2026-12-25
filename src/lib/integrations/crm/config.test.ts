import { describe, expect, it } from 'vitest';
import { hubspotConfig, hubspotStatus } from './hubspot/config';
import { crmBackfillEnabled, crmChatLogEnabled } from './config';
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
  it('keeps every CRM unavailable while its switch is off', () => {
    for (const provider of CRM_PROVIDERS) expect(crmAdapter(provider).status({ APP_URL: 'https://app.test/' }).enabled, provider).toBe(false);
  });
});

describe('CRM chat log switch (v2.1-i)', () => {
  it.each(['TRUE', '1', 'yes', ' true', 'true ', '', undefined])('%j keeps it off', (value) => {
    expect(crmChatLogEnabled({ CRM_CHAT_LOG_ENABLED: value })).toBe(false);
  });
  it('is on only with exactly true', () => expect(crmChatLogEnabled({ CRM_CHAT_LOG_ENABLED: 'true' })).toBe(true));
});

describe('CRM backfill switch (left-b)', () => {
  it.each(['TRUE', '1', 'yes', ' true', 'true ', '', undefined])('%j keeps it off', (value) => {
    expect(crmBackfillEnabled({ CRM_BACKFILL_ENABLED: value })).toBe(false);
  });
  it('is on only with exactly true', () => expect(crmBackfillEnabled({ CRM_BACKFILL_ENABLED: 'true' })).toBe(true));
});
