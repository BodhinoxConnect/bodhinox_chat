// AI credits (plan key `ai_messages`, docs/billing-limits.md "Metering"). Usage is
// metered in quarter credits so nothing is fractional: one AI reply to a customer
// costs a whole credit (4 quarters), a helper action a quarter credit (1).
// No imports, so the browser can use it too.

export const AI_CREDIT_QUARTERS = { reply: 4, helper: 1 } as const;
export type AiCreditKind = keyof typeof AI_CREDIT_QUARTERS;

/**
 * What every metered AI call costs. Replies are text an AI agent sends (or would
 * send) to a customer; helpers assist staff or build things.
 */
export const AI_CALL_CREDIT = {
  /** Inbox auto-reply (WhatsApp and Instagram DMs). */
  auto_reply: 'reply',
  /** A flow's AI reply step. */
  flow_reply: 'reply',
  /** A public AI reply to an Instagram comment. */
  instagram_comment_reply: 'reply',
  /** A test turn in the agent playground. */
  playground: 'reply',
  /** runAiTask: chat summaries, suggested replies, assessments, insights, auto-labels, translations. */
  assistant_task: 'helper',
  /** The inbox "Draft" (a suggested reply staff review). */
  draft: 'helper',
  /** Lead details pulled from a message for Instagram goals. */
  goal_extraction: 'helper',
  /** Matching a message to a flow intent. */
  intent_match: 'helper',
  /** Template, flow, campaign, product and ad writers (one per request; a corrective retry is the same request). */
  writer: 'helper',
  /** A voice note written out as text (v1.5-a); always on Bodhinox's key. */
  transcription: 'helper',
} as const satisfies Record<string, AiCreditKind>;
export type AiCallSite = keyof typeof AI_CALL_CREDIT;

/** Quarter credits one call at `site` costs. */
export const callQuarters = (site: AiCallSite): number => AI_CREDIT_QUARTERS[AI_CALL_CREDIT[site]];

/** Plan credits to quarter credits (exact). */
export const creditsToQuarters = (credits: number): number => credits * 4;

/** Quarter credits to credits for display: one decimal at most (2.25 -> 2.3). */
export const quartersToCredits = (quarters: number): number => Math.round((quarters * 10) / 4) / 10;
