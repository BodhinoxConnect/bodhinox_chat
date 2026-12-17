// v1.5-d: AI replies with buttons, lists, saved messages and approved templates. AI_RICH_REPLIES_ENABLED=true on web and
// worker. Off (unset or anything else) every AI reply is plain text, the agent's switch and allowed list are hidden and
// not saved, and a tap on an earlier AI button waits for a person. Server only; no imports, so any module can use it.
export function aiRichRepliesEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.AI_RICH_REPLIES_ENABLED === 'true'
}
