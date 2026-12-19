// v2.4-i: the pure part of several DM wordings (no database imports: the flow editor runs the validator too).
// A send_message or ig_private_reply step keeps its first wording in `text`; `alt_texts` holds 0 to 4 more.
import { getT } from "@/lib/i18n/translate";
import { utf8Bytes } from "@/lib/instagram/graph-limits";
import { dmVariationsEnabled, dmVariationsPublicEnabled } from "./dm-variations-flag";

const t = getT("Validation.flows");

export const MAX_ALT_TEXTS = 4;
export const MAX_WORDINGS = MAX_ALT_TEXTS + 1;

/** Server switch, or in the browser the build switch the editor itself follows. */
function switchOn(env: Record<string, string | undefined>): boolean {
  return dmVariationsEnabled(env) || (typeof window !== "undefined" && dmVariationsPublicEnabled());
}

/**
 * The wordings a step sends, in rotation order: [text, ...non-blank alt_texts], at most 5.
 * With DM_VARIATIONS_ENABLED off (or no alt_texts array) it is [text] only, exactly as before.
 */
export function nodeWordings(cfg: { text?: unknown; alt_texts?: unknown }, env: Record<string, string | undefined> = process.env): string[] {
  // Unchanged from before when off: the step's own text, whatever it holds.
  const first = cfg.text as string;
  if (!dmVariationsEnabled(env) || !Array.isArray(cfg.alt_texts)) return [first];
  const alts = cfg.alt_texts.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
  return [first, ...alts].slice(0, MAX_WORDINGS);
}

export interface WordingIssue {
  severity: "error" | "warning";
  scope: "node";
  node_key: string;
  field: string;
  message: string;
}

/**
 * Publish checks for `alt_texts`, the same as for the single text: each wording must be non-empty and within
 * the step's limit (characters for send_message, UTF-8 bytes for ig_private_reply). With the switch off,
 * extra wordings only warn (only the first text is sent), so a flow saved while it was on still publishes.
 */
export function wordingIssues(nodeKey: string, cfg: { alt_texts?: unknown }, limit: { chars?: number; bytes?: number },
  env: Record<string, string | undefined> = process.env): WordingIssue[] {
  const issues: WordingIssue[] = [];
  const at = (field: string, message: string, severity: "error" | "warning" = "error") =>
    issues.push({ severity, scope: "node", node_key: nodeKey, field, message });
  const alts = cfg.alt_texts;
  if (alts === undefined || alts === null) return issues;
  if (!Array.isArray(alts) || alts.length > MAX_ALT_TEXTS) {
    at("alt_texts", t("wordingsTooMany", { max: MAX_WORDINGS }));
    return issues;
  }
  alts.forEach((alt, i) => {
    const field = `alt_texts.${i}`;
    if (typeof alt !== "string" || !alt.trim()) at(field, t("wordingEmpty", { n: i + 2 }));
    else if (limit.chars !== undefined && alt.length > limit.chars) at(field, t("wordingTooLong", { n: i + 2, max: limit.chars }));
    else if (limit.bytes !== undefined && utf8Bytes(alt) > limit.bytes) at(field, t("wordingTooLong", { n: i + 2, max: limit.bytes }));
  });
  if (alts.length > 0 && !switchOn(env)) at("alt_texts", t("wordingsOff"), "warning");
  return issues;
}
