// Zoho CRM is not built yet (v2.1-e fills this folder in).
import { crmSwitchOn, type CrmEnv } from '../config';

export const zohoSwitchOn = (env: CrmEnv = process.env): boolean => crmSwitchOn('zoho', env);
