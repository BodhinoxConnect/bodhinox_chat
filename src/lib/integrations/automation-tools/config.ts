/**
 * Automation tools (v1.2-f): the switch, the tools and their links for Settings > Integrations. Default off:
 * /api/account/automation-tools answers 404 and Settings shows nothing new. The switch hides the page only; the
 * Zapier, Make and n8n packages (integrations/) use the public API under its own API-key scopes and plan check.
 * No server-only imports here: the browser reads the types.
 */
import type { ApiScope } from '@/lib/api-keys/scopes';

/** Server switch: AUTOMATION_TOOLS_ENABLED is exactly 'true' (web only). */
export function automationToolsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.AUTOMATION_TOOLS_ENABLED === 'true';
}

export const AUTOMATION_TOOL_IDS = ['zapier', 'make', 'n8n', 'pabbly', 'viasocket', 'integrately', 'zohoFlow'] as const;
export type AutomationToolId = (typeof AUTOMATION_TOOL_IDS)[number];

/** What a key needs for every trigger and action of the packages, and nothing more. */
export const RECOMMENDED_SCOPES: readonly ApiScope[] = [
  'contacts:read', 'contacts:write', 'messages:send', 'webhooks:manage', 'templates:read', 'flows:read',
];

const MAX_LINK_CHARS = 500;

function isSafeLink(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > MAX_LINK_CHARS) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password;
  } catch {
    return false;
  }
}

/**
 * AUTOMATION_TOOL_LINKS: a JSON object from tool id to its public https page, e.g. {"zapier":"https://zapier.com/..."}.
 * Anything else (unknown tool, http, a login in the address, bad JSON) is dropped without an error or a log line.
 */
export function parseAutomationToolLinks(raw: string | undefined): Partial<Record<AutomationToolId, string>> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw ?? '');
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const links = parsed as Record<string, unknown>;
  return Object.fromEntries(AUTOMATION_TOOL_IDS.filter((id) => Object.hasOwn(links, id) && isSafeLink(links[id])).map((id) => [id, links[id]]));
}

/** What GET /api/account/automation-tools answers. */
export interface AutomationToolsData {
  tools: { id: AutomationToolId; url: string | null }[];
  apiBaseUrl: string;
  scopes: readonly string[];
}
