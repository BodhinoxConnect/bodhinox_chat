// Which Instagram inbound messages the AI auto-reply may answer (Phase 2 parity,
// gap G5). Pure: no database imports, shared by the webhook parser, the
// inbound routing (inbound-actions.ts) and the AI context builder.
//
//   text                      answered
//   story_reply with words    answered (the customer typed a reply to a story)
//   story_reply emoji only    a quick reaction: never answered, recorded as unreadable
//   share (post, reel, story mention, share to story), media
//                             never answered, recorded as unreadable

/** Text made only of emoji (a story reaction): at least one pictograph, no letters or digits, short. */
export function isEmojiOnly(text: string | null | undefined): boolean {
  if (!text) return false;
  const trimmed = text.trim();
  return trimmed.length > 0 && trimmed.length <= 32 && /\p{Extended_Pictographic}/u.test(trimmed) &&
    !/[\p{L}\p{N}]/u.test(trimmed.replace(/\p{Extended_Pictographic}/gu, '')) &&
    /^[\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}‍️\s]+$/u.test(trimmed);
}

/** A story reply the customer typed words into (not an emoji reaction). */
export function isTypedStoryReply(contentType: string | null | undefined, text: string | null | undefined): boolean {
  return contentType === 'story_reply' && typeof text === 'string' && text.trim().length > 0 && !isEmojiOnly(text);
}

/** An Instagram inbound the AI may answer: typed text, or a typed reply to a story. */
export function instagramAiReadable(contentType: string | null | undefined, text: string | null | undefined): boolean {
  if (contentType === 'text') return typeof text === 'string' && text.trim().length > 0;
  return isTypedStoryReply(contentType, text);
}

const UNREADABLE = new Set(['image', 'audio', 'video', 'document', 'location', 'share']);

/** An Instagram inbound the AI cannot read: media, shares and story mentions, and emoji-only story reactions. */
export function instagramAiUnreadable(contentType: string | null | undefined, text: string | null | undefined): boolean {
  if (contentType === 'story_reply') return !isTypedStoryReply(contentType, text);
  return typeof contentType === 'string' && UNREADABLE.has(contentType);
}
