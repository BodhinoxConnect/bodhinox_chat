// LeadSquared's switch and its regions (v2.1-g). There is nothing else to configure: every customer brings their own keys.
import { crmSwitchOn, type CrmEnv } from '../config';
import type { CrmAvailability } from '../types';

/**
 * The only hosts that are ever called, each with its web address (apidocs.leadsquared.com, read on 18 Dec 2026). The web address of Singapore
 * is not confirmed, so its records get no "Open in LeadSquared" link. A new LeadSquared region has to be added here.
 */
const REGIONS: ReadonlyMap<string, string | null> = new Map([
  ['api.leadsquared.com', null],
  ['api-us11.leadsquared.com', 'us11.leadsquared.com'],
  ['api-in21.leadsquared.com', 'in21.leadsquared.com'],
  ['api-in22.leadsquared.com', 'in22.leadsquared.com'],
  ['api-me61.leadsquared.com', 'me61.leadsquared.com'],
  ['api-ir31.leadsquared.com', 'ir31.leadsquared.com'],
  ['api-ca12.leadsquared.com', 'ca12.leadsquared.com'],
]);

export const isLeadSquaredHost = (host: string): boolean => REGIONS.has(host);
export const leadSquaredWebHost = (apiHost: string): string | null => REGIONS.get(apiHost) ?? null;

/** The API host as an admin pastes it ("https://api-in21.leadsquared.com/v2/" too), or null when it is not one of LeadSquared's. */
export function parseLeadSquaredHost(input: string): string | null {
  const host = input.trim().toLowerCase().replace(/^https:\/\//, '').replace(/(\/v2)?\/?$/, '');
  return isLeadSquaredHost(host) ? host : null;
}

export function leadSquaredStatus(env: CrmEnv = process.env): CrmAvailability {
  return crmSwitchOn('leadsquared', env) ? { enabled: true } : { enabled: false, reason: 'flag_off' };
}
