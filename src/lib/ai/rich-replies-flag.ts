// v1.5-d: AI replies with buttons, lists, saved messages and approved templates. AI_RICH_REPLIES_ENABLED=true on web and
// worker. Off (unset or anything else) every AI reply is plain text, the agent's switch and allowed list are hidden and
// not saved, and a tap on an earlier AI button waits for a person. Server only; no imports, so any module can use it.
export function aiRichRepliesEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.AI_RICH_REPLIES_ENABLED === 'true'
}

// v1.5-e: files of the agent's list and product photos in those replies. AI_MEDIA_REPLIES_ENABLED=true on web and worker,
// and only together with AI_RICH_REPLIES_ENABLED. Off, no reply reads or sends a file and the agent's stored files are
// hidden and left alone.
export function aiMediaRepliesEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return aiRichRepliesEnabled(env) && env.AI_MEDIA_REPLIES_ENABLED === 'true'
}

// v1.5-f: the AI sells from the catalogue: product cards and a link to a cart it filled. AI_SELLING_ENABLED=true on web
// and worker, and only together with AI_RICH_REPLIES_ENABLED (AI_MEDIA_REPLIES_ENABLED and Meta keys are not needed).
// Off, no reply is offered shop items, a products or cart block is stripped and the plain text goes, no storefront
// session is made, and the agent's "selling" switch is hidden and not saved.
export function aiSellingEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return aiRichRepliesEnabled(env) && env.AI_SELLING_ENABLED === 'true'
}
