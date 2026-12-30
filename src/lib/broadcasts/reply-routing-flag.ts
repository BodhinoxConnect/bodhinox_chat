/**
 * Who gets the replies to a campaign (backlog 71): the switch and what the wizard needs (no server imports here); the rest is
 * lib/broadcasts/reply-routing.
 *
 * CAMPAIGN_REPLY_ROUTING_ENABLED (web and worker, worker first): exactly "true". There is no build variable: the wizard asks
 * GET /api/broadcasts/personalise. Off: the wizard shows nothing new, a create request with these settings is refused, drafts
 * drop them, and replies are marked and routed as before. Turned off later, a campaign that has them is treated like any
 * other: the bots and the normal routing rules decide, and its messages move chats up in the list again.
 */
export function campaignReplyRoutingEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.CAMPAIGN_REPLY_ROUTING_ENABLED === 'true';
}

/** bots_first: flows, rules and the AI answer first. direct: nobody automatic answers the first reply. */
export const REPLY_MODES = ['bots_first', 'direct'] as const;
export type ReplyMode = (typeof REPLY_MODES)[number];

/** One member or one team, the shape of a tracked chat link's assign_to. */
export type ReplyAssignTo = { mode: 'member'; user_id: string } | { mode: 'team'; team_id: string };
export interface ReplyRouting { mode: ReplyMode; assignTo: ReplyAssignTo }
