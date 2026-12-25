import { canEditSettings, canSendMessages, type AccountRole } from '@/lib/auth/roles';

/** The Khaga AI page's tabs: the daily work. The set-once pages are in Settings (MOVED_TABS). */
export const AGENT_TABS = ['agents', 'knowledge', 'activity', 'quality', 'learnings'] as const;
export type AgentTab = (typeof AGENT_TABS)[number];

/** Old links keep working: /agents?tab=playground opens the agent list (each agent has its test chat). */
const LEGACY_TABS: Record<string, AgentTab> = {
  playground: 'agents',
};

/** Tabs that moved to Settings, and the settings section each one is now. Saved notifications still link the old way. */
const MOVED_TABS: Record<string, string> = {
  setup: 'ai-setup',
  features: 'ai',
  channels: 'ai-channels',
  usage: 'ai-usage',
};

/** Where an old ?tab= link to a moved page goes, or null. */
export function movedTabHref(value: string | null): string | null {
  return value && Object.hasOwn(MOVED_TABS, value) ? `/settings?tab=${MOVED_TABS[value]}` : null;
}

/** The tab a ?tab= value asks for, or null. */
export function requestedTab(value: string | null): AgentTab | null {
  if (!value) return null;
  if ((AGENT_TABS as readonly string[]).includes(value)) return value as AgentTab;
  return LEGACY_TABS[value] ?? null;
}

/**
 * The tabs a role sees, in order. Quality and the activity log are for admins
 * and owners (they hold customer text); Learnings for anyone who can send messages.
 */
export function visibleAgentTabs(role: AccountRole | null): AgentTab[] {
  return AGENT_TABS.filter((tab) => {
    if (tab === 'learnings') return role !== null && canSendMessages(role);
    if (tab === 'quality' || tab === 'activity') return role !== null && canEditSettings(role);
    return true;
  });
}
