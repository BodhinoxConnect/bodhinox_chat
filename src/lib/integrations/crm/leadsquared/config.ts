// LeadSquared is not built yet (v2.1-g fills this folder in).
import { crmSwitchOn, type CrmEnv } from '../config';

export const leadsquaredSwitchOn = (env: CrmEnv = process.env): boolean => crmSwitchOn('leadsquared', env);
