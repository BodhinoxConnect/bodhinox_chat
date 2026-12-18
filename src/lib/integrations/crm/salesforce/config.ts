// Salesforce's app settings (v2.1-f). Off unless the switch is on and the client id and secret are set.
import { crmSwitchOn, type CrmEnv } from '../config';
import { CrmError, type CrmAvailability } from '../types';

/** Spring '26. The only place that names it. */
export const SALESFORCE_API_VERSION = 'v66.0';

export interface SalesforceConfig { clientId: string; clientSecret: string; redirectUri: string }

const trimmed = (value: string | undefined): string | null => value?.trim() || null;

export function salesforceConfig(env: CrmEnv = process.env): SalesforceConfig | null {
  if (!crmSwitchOn('salesforce', env)) return null;
  const clientId = trimmed(env.CRM_SALESFORCE_CLIENT_ID), clientSecret = trimmed(env.CRM_SALESFORCE_CLIENT_SECRET);
  const appUrl = trimmed(env.APP_URL);
  const redirectUri = trimmed(env.CRM_SALESFORCE_REDIRECT_URI)
    ?? (appUrl ? `${appUrl.replace(/\/+$/, '')}/api/integrations/crm/salesforce/callback` : null);
  return clientId && clientSecret && redirectUri && /^https?:\/\//.test(redirectUri) ? { clientId, clientSecret, redirectUri } : null;
}

export function salesforceStatus(env: CrmEnv = process.env): CrmAvailability {
  if (!crmSwitchOn('salesforce', env)) return { enabled: false, reason: 'flag_off' };
  return salesforceConfig(env) ? { enabled: true } : { enabled: false, reason: 'not_configured' };
}

export function requireSalesforceConfig(): SalesforceConfig {
  const config = salesforceConfig();
  if (!config) throw new CrmError('rejected', 'not_available');
  return config;
}
