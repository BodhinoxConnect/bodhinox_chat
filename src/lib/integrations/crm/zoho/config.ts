// Zoho CRM's settings and data centres (v2.1-e). Off unless the switch is on and the client id and secret are set.
import { crmSwitchOn, type CrmEnv } from '../config';
import { CrmError, type CrmAvailability } from '../types';

/** v9 could not be read on Zoho's site and v10 does not exist (checked 18 Dec 2026). */
export const ZOHO_API_VERSION = 'v8';

export interface ZohoConfig { clientId: string; clientSecret: string; redirectUri: string }

const trimmed = (value: string | undefined): string | null => value?.trim() || null;

export function zohoConfig(env: CrmEnv = process.env): ZohoConfig | null {
  if (!crmSwitchOn('zoho', env)) return null;
  const clientId = trimmed(env.CRM_ZOHO_CLIENT_ID), clientSecret = trimmed(env.CRM_ZOHO_CLIENT_SECRET);
  const appUrl = trimmed(env.APP_URL);
  const redirectUri = trimmed(env.CRM_ZOHO_REDIRECT_URI)
    ?? (appUrl ? `${appUrl.replace(/\/+$/, '')}/api/integrations/crm/zoho/callback` : null);
  return clientId && clientSecret && redirectUri && /^https?:\/\//.test(redirectUri) ? { clientId, clientSecret, redirectUri } : null;
}

export function zohoStatus(env: CrmEnv = process.env): CrmAvailability {
  if (!crmSwitchOn('zoho', env)) return { enabled: false, reason: 'flag_off' };
  return zohoConfig(env) ? { enabled: true } : { enabled: false, reason: 'not_configured' };
}

export function requireZohoConfig(): ZohoConfig {
  const config = zohoConfig();
  if (!config) throw new CrmError('rejected', 'not_available');
  return config;
}

/**
 * Notes and calls are asked for now, so that nobody has to connect again for v2.1-i and v2.1-j. Adding a note to a contact needs the create
 * access of contacts. Nothing here can change or delete a record (see ZOHO_UPDATE_SCOPES).
 */
export const ZOHO_SCOPES = [
  'ZohoCRM.modules.leads.READ', 'ZohoCRM.modules.leads.CREATE', 'ZohoCRM.modules.contacts.READ', 'ZohoCRM.modules.contacts.CREATE',
  'ZohoCRM.modules.notes.CREATE', 'ZohoCRM.modules.calls.CREATE', 'ZohoCRM.settings.fields.READ', 'ZohoCRM.org.READ', 'ZohoSearch.securesearch.READ',
] as const;

/**
 * v2.1-k: change access for the opt-in chat-link field. Asked for only on a sign-in started with { chat_link: true } (the chat-link setting
 * offers it), so an ordinary sign-in keeps ZOHO_SCOPES and its consent screen. The required check stays on ZOHO_SCOPES. The stored scopes
 * list these only when that sign-in granted them, and the chat-link field cannot be chosen for Zoho before then.
 */
export const ZOHO_UPDATE_SCOPES = ['ZohoCRM.modules.leads.UPDATE', 'ZohoCRM.modules.contacts.UPDATE'] as const;

export interface ZohoDataCentre { code: string; accounts: string; api: string; web: string }

/** Every address we call comes from this table, never from what Zoho or a browser sends. `web` is for links only. */
export const ZOHO_DATA_CENTRES: readonly ZohoDataCentre[] = [
  { code: 'us', accounts: 'https://accounts.zoho.com', api: 'https://www.zohoapis.com', web: 'https://crm.zoho.com' },
  { code: 'eu', accounts: 'https://accounts.zoho.eu', api: 'https://www.zohoapis.eu', web: 'https://crm.zoho.eu' },
  { code: 'in', accounts: 'https://accounts.zoho.in', api: 'https://www.zohoapis.in', web: 'https://crm.zoho.in' },
  { code: 'au', accounts: 'https://accounts.zoho.com.au', api: 'https://www.zohoapis.com.au', web: 'https://crm.zoho.com.au' },
  { code: 'jp', accounts: 'https://accounts.zoho.jp', api: 'https://www.zohoapis.jp', web: 'https://crm.zoho.jp' },
  { code: 'sa', accounts: 'https://accounts.zoho.sa', api: 'https://www.zohoapis.sa', web: 'https://crm.zoho.sa' },
  { code: 'ca', accounts: 'https://accounts.zohocloud.ca', api: 'https://www.zohoapis.ca', web: 'https://crm.zohocloud.ca' },
];

const HOSTS = new Set(ZOHO_DATA_CENTRES.flatMap((dc) => [new URL(dc.accounts).hostname, new URL(dc.api).hostname]));
/** Exact names only: no suffix, and not the web ones. */
export const zohoHostAllowed = (host: string): boolean => HOSTS.has(host);

export function dataCentre(code: string | undefined): ZohoDataCentre {
  const found = ZOHO_DATA_CENTRES.find((dc) => dc.code === code);
  if (!found) throw new CrmError('blocked', 'unexpected_host');
  return found;
}

/** The callback names the person's accounts server. It only picks a row of the table; anything else is refused before any call. */
export function dataCentreFromAccountsServer(value: string | null): ZohoDataCentre {
  const origin = value?.replace(/\/$/, '');
  const found = ZOHO_DATA_CENTRES.find((dc) => dc.accounts === origin);
  if (!found) throw new CrmError('blocked', 'unexpected_host');
  return found;
}
