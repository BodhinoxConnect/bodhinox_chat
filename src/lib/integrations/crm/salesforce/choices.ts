// What an admin chooses before signing in to Salesforce (v2.1-f), for the browser and the server.
export interface SalesforceOptions { environment: 'production' | 'sandbox'; create_as: 'lead' | 'contact' }

/** The choices of a stored connection, or the defaults. */
export const salesforceOptionsOf = (stored?: Record<string, string>): SalesforceOptions => ({
  environment: stored?.environment === 'sandbox' ? 'sandbox' : 'production', create_as: stored?.create_as === 'contact' ? 'contact' : 'lead',
});
