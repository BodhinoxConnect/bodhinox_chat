// V1.2 website chat: the switch and the pure helpers both the server and the browser use (no node
// imports). While WEBCHAT_ENABLED is anything but exactly 'true', every /api/webchat route answers 404,
// the Settings tab is hidden and the plan keys web_chat / web_widgets are left out of the customer
// plan payloads, so production behaves exactly as before.

type Env = Record<string, string | undefined>;

/** Website chat is on only when WEBCHAT_ENABLED is exactly 'true'. */
export function webchatEnabled(env: Env = process.env): boolean {
  return env.WEBCHAT_ENABLED === 'true';
}

export const WIDGET_NAME_MAX = 80;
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
