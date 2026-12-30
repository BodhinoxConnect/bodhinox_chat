/**
 * Backlog 339: the order and payment triggers also start Instagram flows, in the Instagram chat of the order
 * (event-start.ts). Off by default: the picker hides them for Instagram flows, publishing such a flow is refused and an
 * event only looks at WhatsApp, until INSTAGRAM_ORDER_FLOWS_ENABLED=true (exactly, with INSTAGRAM_ENABLED). Set it on web
 * and worker. A file of its own without imports, so the dry run may read it too.
 */
export function instagramOrderFlowsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.INSTAGRAM_ENABLED?.trim() === 'true' && env.INSTAGRAM_ORDER_FLOWS_ENABLED?.trim() === 'true';
}
