// V1.5 website chat AI part 2 (v1.5-j): page rules. Pure, so the server, the chat frame and the Settings tab share it.
// A rule is a '*' page pattern (display-rules.ts: never a regular expression) and what it picks for that page: an AI
// agent, a greeting and up to four starter questions. The first rule in stored order whose pattern matches the page's
// path wins, and only while the page's host is on the widget's current allowed domains. The browser only ever gets
// the greeting and the starters (publicPageAgent), never agent ids or patterns.
import { matchPattern, normalizePattern } from './display-rules';
import { hostAllowed, parsePageUrl } from './page-url';

export const MAX_AGENT_RULES = 10;
export const RULE_GREETING_MAX = 300;
export const RULE_STARTERS_MAX = 4;
export const RULE_STARTER_MAX = 80;
export const AI_NAME_MAX = 40;

export interface AgentRule { pattern: string; agent_id: string | null; greeting: string | null; starters: string[] }
export interface PublicPageAgent { greeting: string | null; starters: string[] }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Control characters, line separators and lone surrogates; the greeting may keep \n.
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\ud800-\udfff]/u;
const CONTROL_BUT_NEWLINE = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029\ud800-\udfff]/u;
const RULE_KEYS = ['agent_id', 'greeting', 'pattern', 'starters'];

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const exactKeys = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).sort().join(',') === [...keys].sort().join(',');

/** A greeting trimmed, '' = null, at most 300 characters, no control characters but \n; undefined when invalid. */
function greetingOf(value: unknown): string | null | undefined {
  if (value === null) return null;
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (!text) return null;
  return text.length <= RULE_GREETING_MAX && !CONTROL_BUT_NEWLINE.test(text) ? text : undefined;
}

/** Starter questions: at most 4, each trimmed to 1..80 characters without control characters; null when invalid. */
function startersOf(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > RULE_STARTERS_MAX) return null;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') return null;
    const text = item.trim();
    if (!text || text.length > RULE_STARTER_MAX || CONTROL.test(text)) return null;
    out.push(text);
  }
  return out;
}

/** PUT body `{ rules: [{ pattern, agent_id, greeting, starters }] }` (exactly those keys), at most 10 rules; else null. */
export function parseAgentRulesInput(body: unknown): AgentRule[] | null {
  if (!isObject(body) || !exactKeys(body, ['rules']) || !Array.isArray(body.rules) || body.rules.length > MAX_AGENT_RULES) return null;
  const out: AgentRule[] = [];
  for (const raw of body.rules) {
    if (!isObject(raw) || !exactKeys(raw, RULE_KEYS)) return null;
    const pattern = normalizePattern(raw.pattern);
    if (!pattern || out.some((rule) => rule.pattern === pattern)) return null;
    if (raw.agent_id !== null && (typeof raw.agent_id !== 'string' || !UUID.test(raw.agent_id))) return null;
    const greeting = greetingOf(raw.greeting);
    const starters = startersOf(raw.starters);
    if (greeting === undefined || !starters) return null;
    const agentId = raw.agent_id === null ? null : raw.agent_id.toLowerCase();
    if (!agentId && !greeting && !starters.length) return null;
    out.push({ pattern, agent_id: agentId, greeting, starters });
  }
  return out;
}

/**
 * The rule for a page: none when the address is not http(s) or its host is not on the widget's allowed domains,
 * else the first rule (stored order) whose pattern matches its path. The query and fragment never count.
 */
export function pickPageRule<T extends { pattern: string }>(rules: readonly T[], pageUrl: string | null,
  allowedDomains: readonly string[]): T | null {
  const page = parsePageUrl(pageUrl);
  if (!page || !hostAllowed(page.host, allowedDomains)) return null;
  const path = new URL(page.pageUrl).pathname;
  return rules.find((rule) => matchPattern(rule.pattern, path)) ?? null;
}

/** What the visitor's browser gets from a rule: its greeting and starters, or null when it has neither. */
export function publicPageAgent(rule: Pick<AgentRule, 'greeting' | 'starters'> | null): PublicPageAgent | null {
  if (!rule || (!rule.greeting && !rule.starters.length)) return null;
  return { greeting: rule.greeting, starters: [...rule.starters] };
}

/** The frame's strict reader of a session body's page_agent: the same limits, else null. */
export function parsePageAgent(value: unknown): PublicPageAgent | null {
  if (!isObject(value) || !exactKeys(value, ['greeting', 'starters'])) return null;
  const greeting = greetingOf(value.greeting);
  const starters = startersOf(value.starters);
  if (greeting === undefined || !starters) return null;
  return publicPageAgent({ greeting, starters });
}

/** The AI's display name in the widget: trimmed, 1..40 characters, no control characters; else null. */
export function aiDisplayName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text && text.length <= AI_NAME_MAX && !CONTROL.test(text) ? text : null;
}
