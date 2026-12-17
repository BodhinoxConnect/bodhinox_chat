// Salesforce is not built yet (v2.1-f fills this folder in).
import { crmSwitchOn, type CrmEnv } from '../config';

export const salesforceSwitchOn = (env: CrmEnv = process.env): boolean => crmSwitchOn('salesforce', env);
