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

// v1.5-g: the AI takes the order: a draft order priced from the database and a Razorpay payment link, for an agent whose
// owner set a cart limit (ai_agents.order_max_minor). AI_ORDER_TAKING_ENABLED=true on web and worker, and only together
// with AI_SELLING_ENABLED (so AI_RICH_REPLIES_ENABLED too). Off, the prompt never offers a payment link, a payment_link
// block is stripped and the plain text goes, no order, link, follow-up or branch line is made, the agent's limit and
// follow-up text are hidden and not saved, and an already queued follow-up job skips.
export function aiOrderTakingEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return aiSellingEnabled(env) && env.AI_ORDER_TAKING_ENABLED === 'true'
}
