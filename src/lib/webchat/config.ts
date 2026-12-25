// V1.2 website chat: the switch and the pure helpers both the server and the browser use (no node
// imports). While WEBCHAT_ENABLED is anything but exactly 'true', every /api/webchat route answers 404,
// the Settings tab is hidden and the plan keys web_chat / web_widgets are left out of the customer
// plan payloads, so production behaves exactly as before.

type Env = Record<string, string | undefined>;

/** Website chat is on only when WEBCHAT_ENABLED is exactly 'true'. */
export function webchatEnabled(env: Env = process.env): boolean {
  return env.WEBCHAT_ENABLED === 'true';
}

/**
 * v1.5-i: the AI may answer in the website chat only when WEBCHAT_AI_ENABLED is exactly 'true' (and
 * website chat itself is on). Off: no AI in web chats, and every AI web chat option is hidden or refused.
 */
export function webchatAiEnabled(env: Env = process.env): boolean {
  return webchatEnabled(env) && env.WEBCHAT_AI_ENABLED === 'true';
}

/**
 * left-e: flows may run in the website chat only when WEBCHAT_FLOWS_ENABLED is exactly 'true' (and website
 * chat itself is on). Off: no flow starts or continues there, and none can be created or published.
 */
export function webchatFlowsEnabled(env: Env = process.env): boolean {
  return webchatEnabled(env) && env.WEBCHAT_FLOWS_ENABLED === 'true';
}

/**
 * v2.2-f: website pop-ups ("Get it on WhatsApp") exist only when WEBCHAT_POPUPS_ENABLED is exactly 'true' (and website
 * chat itself is on). Off: the script, the routes and the settings tab are hidden and no message is read for a code.
 */
export function webchatPopupsEnabled(env: Env = process.env): boolean {
  return webchatEnabled(env) && env.WEBCHAT_POPUPS_ENABLED === 'true';
}

/** v2.2-f: a pop-up's code can be claimed for this long after it was made. */
export const POPUP_CODE_TTL_HOURS = 24;
/** v2.2-f: codes nobody claimed are deleted this many days after they expired. */
export const WEB_POPUP_CODE_KEEP_DAYS = 30;
export const MAX_POPUPS_PER_WIDGET = 10;
/** v2.2-f: how many enabled pop-ups of a widget a page may get. */
export const PUBLIC_POPUPS_MAX = 5;

/** left-e: a flow run ends when nothing happened in the chat for this long (the visit's own reuse window, ingest.ts). */
export const WEBCHAT_FLOW_SESSION_MINUTES = 30;

/** v1.5-i: a visitor message longer than this (UTF-16 units) gets no AI reply. */
export const WEBCHAT_AI_INPUT_MAX = 1000;
/** v1.5-i: all visitor turns since the last reply (each goes into the prompt) longer than this together get no AI reply. */
export const WEBCHAT_AI_INPUT_TOTAL_MAX = 2000;
/** v1.5-i: AI replies per widget per 24-hour window, unless the widget sets its own (1..WEBCHAT_AI_DAILY_CAP_MAX). */
export const WEBCHAT_AI_DAILY_CAP_DEFAULT = 200;
export const WEBCHAT_AI_DAILY_CAP_MAX = 5000;

/** Visits and visitors that never became a contact are deleted this many days after they were last seen. */
export const WEBCHAT_ORPHAN_DAYS = 30;
export const WIDGET_NAME_MAX = 80;
/** Longest website chat message, visitor or team (UTF-16 units). */
export const WEBCHAT_MAX_TEXT = 4000;

/**
 * Website chat text, from a visitor or the team: NUL refused, other C0 controls (except \n and \t)
 * and DEL removed, trimmed, 1..4000 UTF-16 units; else null.
 */
export function cleanChatText(input: unknown): string | null {
  if (typeof input !== 'string' || input.includes('\u0000')) return null;
  const text = input.replace(/[\u0001-\u0008\u000b-\u001f\u007f]/g, '').trim();
  return text.length >= 1 && text.length <= WEBCHAT_MAX_TEXT ? text : null;
}
export const MAX_ALLOWED_DOMAINS = 20;

const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const TOP_LABEL = /^([a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;
// Schemes, paths, queries, fragments, userinfo, ports, IPv6 brackets and whitespace.
const FORBIDDEN = /[/?#@:[\]\s]/;

/**
 * One allowed domain, normalised (trimmed, lower-case), or null when it is not a plain host name:
 * `example.com`, `shop.example.co.in` or a leading wildcard `*.example.com`. IP addresses, localhost,
 * ports, paths, schemes and non-ASCII (type punycode) are refused.
 */
export function parseAllowedDomain(input: string): string | null {
  if (typeof input !== 'string') return null;
  const value = input.trim().toLowerCase();
  if (!value || value.length > 253) return null;
  if (!/^[\x21-\x7e]+$/.test(value)) return null;
  if (FORBIDDEN.test(value)) return null;
  const host = value.startsWith('*.') ? value.slice(2) : value;
  if (host.includes('*')) return null;
  const labels = host.split('.');
  if (labels.length < 2) return null;
  if (!labels.every((label) => LABEL.test(label))) return null;
  if (!TOP_LABEL.test(labels[labels.length - 1])) return null;
  return value;
}

/** A list of allowed domains, each parsed and de-duplicated, at most MAX_ALLOWED_DOMAINS; else null. */
export function normalizeAllowedDomains(input: unknown): string[] | null {
  if (!Array.isArray(input)) return null;
  const out: string[] = [];
  for (const item of input) {
    if (typeof item !== 'string') return null;
    const domain = parseAllowedDomain(item);
    if (!domain) return null;
    if (!out.includes(domain)) out.push(domain);
  }
  return out.length > MAX_ALLOWED_DOMAINS ? null : out;
}

/** The install snippet for a widget (the loader itself ships in v1.2-w4). */
export function embedSnippet(origin: string, publicKey: string): string {
  return `<script async src="${origin}/widget/v1.js" data-bodhinox-widget="${publicKey}"></script>`;
}
