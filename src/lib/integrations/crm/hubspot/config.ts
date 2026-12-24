// HubSpot's app settings (v2.1-d). Off unless the switch is on and the client id and secret are set.
import { crmSwitchOn, type CrmEnv } from '../config';
import type { CrmAvailability } from '../types';

export interface HubspotConfig { clientId: string; clientSecret: string; redirectUri: string }

const trimmed = (value: string | undefined): string | null => value?.trim() || null;

export function hubspotConfig(env: CrmEnv = process.env): HubspotConfig | null {
  if (!crmSwitchOn('hubspot', env)) return null;
  const clientId = trimmed(env.CRM_HUBSPOT_CLIENT_ID), clientSecret = trimmed(env.CRM_HUBSPOT_CLIENT_SECRET);
  const appUrl = trimmed(env.APP_URL);
  const redirectUri = trimmed(env.CRM_HUBSPOT_REDIRECT_URI)
    ?? (appUrl ? `${appUrl.replace(/\/+$/, '')}/api/integrations/crm/hubspot/callback` : null);
  return clientId && clientSecret && redirectUri && /^https?:\/\//.test(redirectUri) ? { clientId, clientSecret, redirectUri } : null;
}

export function hubspotStatus(env: CrmEnv = process.env): CrmAvailability {
  if (!crmSwitchOn('hubspot', env)) return { enabled: false, reason: 'flag_off' };
  return hubspotConfig(env) ? { enabled: true } : { enabled: false, reason: 'not_configured' };
}
