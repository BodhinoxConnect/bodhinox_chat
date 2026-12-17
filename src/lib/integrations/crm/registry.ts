// Every CRM adapter by name. v2.1-e, f and g fill in their own folder and never edit this file.
import { hubspotAdapter } from './hubspot/adapter';
import { leadsquaredAdapter } from './leadsquared/adapter';
import type { CrmProvider } from './providers';
import { salesforceAdapter } from './salesforce/adapter';
import type { CrmAdapter } from './types';
import { zohoAdapter } from './zoho/adapter';

const ADAPTERS: Record<CrmProvider, CrmAdapter> = {
  hubspot: hubspotAdapter, zoho: zohoAdapter, salesforce: salesforceAdapter, leadsquared: leadsquaredAdapter,
};

export const crmAdapter = (provider: CrmProvider): CrmAdapter => ADAPTERS[provider];
export const crmAvailable = (provider: CrmProvider): boolean => ADAPTERS[provider].status().enabled;
