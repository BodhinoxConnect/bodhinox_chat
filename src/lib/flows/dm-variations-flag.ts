/**
 * Switch for several wordings of one DM (v2.4-i). Off unless exactly "true".
 *
 * DM_VARIATIONS_ENABLED (web and worker): a send_message or ig_private_reply step with extra wordings
 * (`alt_texts`) sends them in turn, one per send, round robin per step; the chosen wording is stored on the
 * send's outbound intent so a retry sends the same text. NEXT_PUBLIC_DM_VARIATIONS_ENABLED (build): the flow
 * editor shows the extra wordings field. With both unset every step sends its first text (`text`) only, no
 * rotation row is written and nothing else changes. No database imports: the browser imports this file.
 */
export function dmVariationsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.DM_VARIATIONS_ENABLED === 'true';
}

/** Browser mirror; Next inlines the literal process.env.NEXT_PUBLIC_ name at build. */
export function dmVariationsPublicEnabled(): boolean {
  return process.env.NEXT_PUBLIC_DM_VARIATIONS_ENABLED === 'true';
}
