// The four CRM switches (v2.1-d). Exactly `true`, on web and worker. Each is written out so the flag inventory finds it.
import type { CrmProvider } from './providers';

export type CrmEnv = Record<string, string | undefined>;

export function crmSwitchOn(provider: CrmProvider, env: CrmEnv = process.env): boolean {
  switch (provider) {
    case 'hubspot': return env.CRM_HUBSPOT_ENABLED === 'true';
    case 'zoho': return env.CRM_ZOHO_ENABLED === 'true';
    case 'salesforce': return env.CRM_SALESFORCE_ENABLED === 'true';
    case 'leadsquared': return env.CRM_LEADSQUARED_ENABLED === 'true';
  }
}

/** v2.1-i: chats and AI hand-over summaries go to the CRM as notes. Platform-wide, off unless exactly `true`, on web and worker. */
export function crmChatLogEnabled(env: CrmEnv = process.env): boolean {
  return env.CRM_CHAT_LOG_ENABLED === 'true';
}

/** left-b: "Send existing contacts" and "Send later changes". Platform-wide, off unless exactly `true`, on web and worker. */
export function crmBackfillEnabled(env: CrmEnv = process.env): boolean {
  return env.CRM_BACKFILL_ENABLED === 'true';
}
