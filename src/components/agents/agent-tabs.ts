import { canEditSettings, canSendMessages, type AccountRole } from '@/lib/auth/roles';

/**
 * The AI page's tabs, in order: the agents, what they know, where they answer,
 * what they used, the records, then setup (provider, helpers and the wizard).
 */
export const AGENT_TABS = ['agents', 'knowledge', 'channels', 'usage', 'activity', 'setup'] as const;
export type AgentTab = (typeof AGENT_TABS)[number];

/** The sections inside the Activity tab, in order. */
export const ACTIVITY_SECTIONS = ['quality', 'learnings', 'log'] as const;
export type ActivitySection = (typeof ACTIVITY_SECTIONS)[number];

/**
 * Old links keep working: /agents?tab=playground opens the agent list (each
 * agent has its test chat); Quality and Learnings are sections of the Activity
 * tab; Assistant features moved into Setup.
 */
const LEGACY_TABS: Record<string, AgentTab> = {
  playground: 'agents',
  quality: 'activity',
  learnings: 'activity',
  features: 'setup',
};

/** The tab a ?tab= value asks for, or null. */
export function requestedTab(value: string | null): AgentTab | null {
  if (!value) return null;
  if ((AGENT_TABS as readonly string[]).includes(value)) return value as AgentTab;
  return LEGACY_TABS[value] ?? null;
}

/** The Activity section an old ?tab=quality|learnings link meant, or null. */
export function requestedActivitySection(value: string | null): ActivitySection | null {
  return value === 'quality' || value === 'learnings' ? value : null;
}

/**
 * The Activity sections a role sees. Quality and the activity log are for
 * admins and owners (they hold customer text); Learnings for anyone who can
 * send messages.
 */
export function visibleActivitySections(role: AccountRole | null): ActivitySection[] {
  if (role === null) return [];
  return ACTIVITY_SECTIONS.filter((section) =>
    section === 'learnings' ? canSendMessages(role) : canEditSettings(role));
}

/** The AI tabs a role sees, in order. Usage is for admins and owners (the usage log's read policy). */
export function visibleAgentTabs(role: AccountRole | null): AgentTab[] {
  return AGENT_TABS.filter((tab) => {
    if (tab === 'usage') return role !== null && canEditSettings(role);
    if (tab === 'activity') return visibleActivitySections(role).length > 0;
    return true;
  });
}
