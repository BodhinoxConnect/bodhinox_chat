import { canEditSettings, canSendMessages, type AccountRole } from '@/lib/auth/roles';

/**
 * The Khaga AI page's tabs: three in the row (the agents, what they know, the
 * activity log), the rest under More (Behaviour, Quality, Learnings, Usage,
 * Channels, Setup). At most four pills a page.
 */
export const MAIN_AGENT_TABS = ['agents', 'knowledge', 'activity'] as const;
export const MORE_AGENT_TABS = ['features', 'quality', 'learnings', 'usage', 'channels', 'setup'] as const;
export const AGENT_TABS = [...MAIN_AGENT_TABS, ...MORE_AGENT_TABS] as const;
export type AgentTab = (typeof AGENT_TABS)[number];

/** Old links keep working: /agents?tab=playground opens the agent list (each agent has its test chat). */
const LEGACY_TABS: Record<string, AgentTab> = {
  playground: 'agents',
};

/** The tab a ?tab= value asks for, or null. */
export function requestedTab(value: string | null): AgentTab | null {
  if (!value) return null;
  if ((AGENT_TABS as readonly string[]).includes(value)) return value as AgentTab;
  return LEGACY_TABS[value] ?? null;
}

/**
 * The tabs a role sees, in order. Behaviour, Quality, Usage and the activity
 * log are for admins and owners (settings, customer text and the usage log's
 * read policy); Learnings for anyone who can send messages.
 */
export function visibleAgentTabs(role: AccountRole | null): AgentTab[] {
  return AGENT_TABS.filter((tab) => {
    if (tab === 'learnings') return role !== null && canSendMessages(role);
    if (tab === 'features' || tab === 'quality' || tab === 'usage' || tab === 'activity') return role !== null && canEditSettings(role);
    return true;
  });
}
