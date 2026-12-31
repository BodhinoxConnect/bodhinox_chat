// The AI agent's text reply on an Instagram conversation (Stage 2): the inbox
// auto-reply and the flow AI step both send through here, never through the
// WhatsApp sender.
//
//   prepareInstagramAiReply  loads the conversation's Instagram target (worker
//                            role: the app role cannot read the token) and
//                            checks the account, the 24-hour window (AI is
//                            automated: never the Human Agent tag) and the text
//                            limit. It throws InstagramError with a fixed code
//                            BEFORE any outbound intent or send exists, so a
//                            refusal is a certain "not sent".
//   sendInstagramAiReply     re-checks the pause and the caller's ownership
//                            (beforeSend), sends (the sender repeats the
//                            checks with the same instant), then stores the
//                            bot row marked ai_generated and bumps the
//                            conversation preview in one tenant transaction.
//                            With the agent's quick replies (Phase 3) they
//                            ride on the same message (one send, one mid), so
//                            the reply's checkpoint covers them too.
//   sendInstagramAiTyping    best-effort "typing..." before the model call.
//
// The target always comes from the conversation row. Nothing here logs
// customer content, the reply or the token.
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import {
  checkInstagramChoices,
  checkInstagramText,
  loadInstagramTarget,
  sendInstagramChoices,
  sendInstagramText,
  sendInstagramTypingOn,
  storeInstagramSentMessage,
  type InstagramSendContext,
  type InstagramTarget,
} from '@/lib/channels/sender';
import { instagramConfig } from '@/lib/instagram/config';
import { quickRepliesFit, type QuickReply } from '@/lib/instagram/graph-limits';
import { aiQuickReplyPayload } from '@/lib/instagram/postback-payloads';
import { InstagramError, type InstagramErrorCode } from '@/lib/instagram/errors';
import { instagramWindow } from '@/lib/instagram/window';
import { assertBotRepliesEnabled } from '@/lib/whatsapp/bot-pause';

export interface PreparedInstagramAiReply {
  target: InstagramTarget;
  ctx: InstagramSendContext;
  text: string;
  /** The agent's quick replies under the answer; empty for none. Payloads are made here, never by the model. */
  choices: QuickReply[];
}

/** The agent's button titles as quick replies (payload ai-qr:<position>); none when they would not fit. */
export function aiQuickReplies(titles: readonly string[] | undefined): QuickReply[] {
  const choices = (titles ?? []).slice(0, 3).map((title, index) => ({ title, payload: aiQuickReplyPayload(index + 1) }));
  // Stored titles are validated on save; anything that still does not fit sends the answer alone.
  return choices.length && quickRepliesFit(choices) ? choices : [];
}

/**
 * Throws InstagramError (fixed code) when the reply cannot go; nothing is claimed or sent.
 * `quickReplies`: the answering agent's button titles (auto-reply only).
 */
export async function prepareInstagramAiReply(accountId: string, conversationId: string, text: string,
  options: { now?: Date; quickReplies?: readonly string[] } = {}): Promise<PreparedInstagramAiReply> {
  const target = await withTenant({ accountId, role: 'owner' },
    (tx) => loadInstagramTarget(tx, accountId, conversationId), getWorkerPrisma());
  const ctx: InstagramSendContext = { sender: 'automated', now: options.now ?? new Date(), pausable: true };
  const choices = aiQuickReplies(options.quickReplies);
  if (choices.length) checkInstagramChoices(target, text, choices, ctx);
  else checkInstagramText(target, text, ctx);
  return { target, ctx, text, choices };
}

/**
 * Send a prepared reply. Same contract as engineSendText: `beforeSend` may
 * throw to stand down, `onSent` runs once Meta accepted the message (a later
 * throw means sent but not stored). Returns the Meta mid under the engine's
 * historical field name.
 */
export async function sendInstagramAiReply(prepared: PreparedInstagramAiReply, options: {
  beforeSend?: () => Promise<void>;
  onSent?: () => void;
} = {}): Promise<{ whatsapp_message_id: string }> {
  const { target, ctx, text } = prepared;
  const choices = prepared.choices ?? [];
  await assertBotRepliesEnabled(target.accountId, target.conversationId);
  await options.beforeSend?.();
  const sent = choices.length ? await sendInstagramChoices(target, text, choices, ctx) : await sendInstagramText(target, text, ctx);
  options.onSent?.();
  await withTenant({ accountId: target.accountId, role: 'owner' }, async (tx) => {
    const id = await storeInstagramSentMessage(tx, {
      accountId: target.accountId,
      conversationId: target.conversationId,
      senderType: 'bot',
      senderId: null,
      contentType: 'text',
      contentText: text,
      // The inbox shows which buttons went with the answer; the titles are the operator's, not customer content.
      interactivePayload: choices.length ? { ig: { quick_replies: true }, quick_replies: choices.map((c) => c.title) } : null,
      messageId: sent.messageId,
    });
    // The inbox badges AI replies and analytics credits them from this flag.
    if (id) await tx.$executeRaw`UPDATE messages SET ai_generated=true
      WHERE account_id=${target.accountId}::uuid AND id=${id}::uuid`;
    await tx.$executeRaw`UPDATE conversations SET last_message_text=${text}, last_message_at=now(), updated_at=now()
      WHERE account_id=${target.accountId}::uuid AND id=${target.conversationId}::uuid`;
  }, getWorkerPrisma());
  return { whatsapp_message_id: sent.messageId };
}

/**
 * Before any model call: the conversation's Instagram account can send (not
 * disconnected, token and DM permission present, Instagram on) and the 24-hour
 * window is open for an automated sender. Throws InstagramError otherwise.
 */
export async function assertInstagramAiReady(accountId: string, conversationId: string, now: Date = new Date()): Promise<InstagramTarget> {
  const target = await withTenant({ accountId, role: 'owner' },
    (tx) => loadInstagramTarget(tx, accountId, conversationId), getWorkerPrisma());
  if (!instagramConfig()) throw new InstagramError('instagram_not_enabled');
  const decision = instagramWindow({ lastCustomerAt: target.lastCustomerAt, sender: 'automated', humanAgentEnabled: false,
    adReferralAt: target.adReferralAt, ctdEnabled: instagramConfig()?.ctdWindowEnabled === true, now });
  if (!decision.allowed) throw new InstagramError('instagram_window_closed');
  return target;
}

/**
 * "typing..." to the customer before the model call, for a target
 * assertInstagramAiReady just returned (account connected, window open). Fire
 * and forget: one call, short timeout, no retry; never throws, never logs.
 */
export function sendInstagramAiTyping(target: InstagramTarget, now: Date = new Date()): Promise<boolean> {
  return sendInstagramTypingOn(target, { sender: 'automated', now }).catch(() => false);
}

/** A refusal decided before sending (fixed code), or null for any other error. */
export function instagramRefusalCode(error: unknown): InstagramErrorCode | null {
  return error instanceof InstagramError ? error.code : null;
}
