// Salesforce is not built yet: never available, whatever CRM_SALESFORCE_ENABLED says (v2.1-f replaces this).
import { stubAdapter } from '../stub';

export const salesforceAdapter = stubAdapter('salesforce');
