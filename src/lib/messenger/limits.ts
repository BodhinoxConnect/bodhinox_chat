// What Facebook Messenger's Send API takes. Pure: the flow editor and its publish checks read it in the browser, the sends on the server.
// Meta's pages "Quick replies", "Button template" and "Generic template", read 26 December 2026. The titles, cards and buttons are as on
// Instagram, so buttonTemplateFits and genericTemplateFits (lib/instagram/graph-limits.ts) hold for Messenger too.
import { quickRepliesFit, type QuickReply } from '@/lib/instagram/graph-limits';
import { MESSENGER_ACCEPT } from './composer';

export const MESSENGER_LIMITS = {
  /** A text is under 2,000 characters. */
  textChars: 1999,
  /** Any file. */
  fileBytes: 25 * 1024 * 1024,
  quickReplies: 13,
  quickReplyTitleChars: 20,
  /** The text above 1 to 3 buttons (button template). */
  buttonTextChars: 640,
  buttons: 3,
  /** Unconfirmed for templates: Meta advises under 20. */
  buttonTitleChars: 20,
  /** Cards in one gallery (generic template). */
  cards: 10,
  cardTitleChars: 80,
  cardSubtitleChars: 80,
} as const;

/** 1 to 13 quick replies, each with a title and payload Meta takes. */
export function messengerQuickRepliesFit(replies: readonly QuickReply[]): boolean {
  return replies.length >= 1 && replies.length <= MESSENGER_LIMITS.quickReplies && replies.every((reply) => quickRepliesFit([reply]));
}

export type MessengerMediaKind = keyof typeof MESSENGER_ACCEPT;

/** The files a flow may send, by step media type and file extension: the types of MESSENGER_ACCEPT. The send checks type and size again. */
export const MESSENGER_MEDIA_FILE: Record<MessengerMediaKind, RegExp> = {
  image: /\.(png|jpe?g|gif)(?:$|[?#&])/i,
  video: /\.mp4(?:$|[?#&])/i,
  audio: /\.(m4a|mp4|aac|wav|mp3)(?:$|[?#&])/i,
  document: /\.(pdf|docx?|xlsx?|pptx?|txt)(?:$|[?#&])/i,
};

/** Whether Messenger takes a file of this type and size (25 MB) as this kind of message. */
export function messengerMediaAllowed(kind: string, mime: string, bytes: number): boolean {
  return Object.hasOwn(MESSENGER_ACCEPT, kind) && MESSENGER_ACCEPT[kind as MessengerMediaKind].split(',').includes(mime.split(';')[0].trim().toLowerCase())
    && Number.isFinite(bytes) && bytes > 0 && bytes <= MESSENGER_LIMITS.fileBytes;
}
