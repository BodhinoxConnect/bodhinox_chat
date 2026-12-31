"use client";
import { authFetch } from "@/lib/auth/client";
import { useAuth } from "@/hooks/use-auth";
import { useFeature } from "@/hooks/use-feature";

import { AiSparkles } from '@/components/ui/ai-sparkles';
import {
  useState,
  useRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  KeyboardEvent,
} from "react";
import {
  Send,
  LayoutTemplate,
  Paperclip,
  Image as ImageIcon,
  Video,
  FileText,
  Mic,
  AudioLines,
  Square,
  X,
  Loader2,
  Plus,
  MessageSquareDashed,
  Zap,
  ClipboardList,
  CreditCard,
  ShoppingBag,
  Store,
  Images,
  MapPin,
  Reply,
  StickyNote,
  Languages,
  ContactRound,
  Sticker,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { GatedButton } from "@/components/ui/gated-button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useCan } from "@/hooks/use-can";
import { useAreaAccess } from "@/hooks/use-area";
import { shouldSendOnEnter } from '@/lib/inbox/composer-keyboard';
import { cn } from "@/lib/utils";
import { toast } from "sonner";
import {
  uploadAccountMedia,
  deleteAccountMedia,
  MEDIA_MAX_BYTES_BY_KIND,
} from "@/lib/storage/upload-media";
import { ReplyQuote } from "./reply-quote";
import { useTranslations } from "next-intl";
import {
  InteractiveBuilder,
  blankButtonsPayload,
} from "@/components/interactive/interactive-builder";
import { validateInteractivePayload } from "@/lib/whatsapp/interactive";
import type { InteractiveMessagePayload, QuickReply, QuickReplyFile } from "@/types";
import { QuickReplyPicker } from "./quick-reply-picker";
import { fillQuickReplyVariables, usesCustomVariables } from "@/lib/inbox/quick-reply-variables";
import { fillPickedQuickReply } from "@/lib/inbox/quick-reply-fill";
import { SendFormDialog } from "./send-form-dialog";
import { SendPaymentLinkDialog } from "./send-payment-link-dialog";
import { SendStorefrontLinkDialog } from "./send-storefront-link-dialog";
import { SendProductDialog } from "@/components/commerce/catalog/send-product-dialog";
import { ComposerRecordDialogs, ComposerRecordItems, type ComposerContact, type ComposerRecord } from "./composer-records";
import { MediaPicker, type PickedMedia } from "./media-library/media-picker";
import type { ConversationChannel } from "@/types";
import { instagramMediaAllowed } from "@/lib/channels/capabilities";
import { MESSENGER_ACCEPT, messengerFile, type MessengerReply } from "@/lib/messenger/composer";
import { MESSENGER_LIMITS } from "@/lib/messenger/config";
import { messengerWindowBanner } from "@/lib/messenger/window";
import { WEBCHAT_IMAGE_TYPES, WEBCHAT_PDF, webchatFileAllowed } from "@/lib/webchat/capabilities";
import { WEBCHAT_MAX_TEXT } from "@/lib/webchat/config";
import { customerNameTextLimit } from "@/lib/inbox/customer-name";
import { Bdi } from "@/components/ui/bdi";
import { INSTAGRAM_LIMITS, utf8Bytes } from "@/lib/instagram/graph-limits";
import { instagramWindowBanner } from "@/lib/instagram/window";
import { AiReplySuggestions, type ReplyOptionView } from "./ai-assist/ai-reply-suggestions";
import { TranslationPanel, useAiTranslate } from "./ai-assist/ai-translate";
import { DictateButton, RewriteMenuItems, useAiRewrite } from "./ai-assist/ai-rewrite";
import { appendPhrase } from "./ai-assist/dictation";
import type { ComposerAiTools } from "./ai-thread-banner";
import { useFollowUps } from "./follow-up-bar";
import { PanelIcon } from "./panel-icon";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { EmojiPicker, SlashQuickReplies, matchQuickReplies, slashQuery, useQuickReplyList } from "./composer-extras";
import { LocationDialog, type SendLocationPayload } from "./location-dialog";
import { ComposerDrafts, DRAFTS_MAX, dragsFiles, pastedFiles, useNoStrayDrop, type MediaDraft } from "./composer-drafts";
import { LinkPreviewCard, useLinkPreview } from "./link-preview-card";
import { ContactCardDialog, type SendContactsPayload } from "./contact-card-dialog";
import { tellCustomerTyping } from "@/lib/inbox/customer-typing-ping";
import { isMovingWebp, shrinkPhoto, toSticker } from "@/lib/media/resize-image";
import { CollisionSendWarning } from "./collision-notice";
import { useVoicePlayer } from "./voice-player";
import {
  GATE_OPEN,
  collisionOnSend,
  collisionOnTypingCount,
  type CollisionGate,
  type PresenceOther,
} from "@/lib/inbox/conversation-presence-shared";

/** Media content types an agent can send from the composer. */
export type ComposerMediaKind = "image" | "video" | "document" | "audio";

/** Storage bucket holding agent-sent chat attachments (migration 023). */
export const CHAT_MEDIA_BUCKET = "chat-media";

/** Meta caps media captions at 1024 chars. Enforced here and in the send route. */
export const MEDIA_CAPTION_MAX = 1024;

/** Hard cap on a single voice recording so it can't blow the upload/
 *  transcode limits — auto-stops the recorder when reached. */
const MAX_RECORDING_SECONDS = 5 * 60;

export interface SendMediaPayload {
  kind: ComposerMediaKind;
  /** Public chat-media URL Meta fetches at send time. */
  mediaUrl: string;
  /**
   * Storage object path — lets the caller GC the object if the send fails.
   * Empty for a media-library file, which the library owns and must never
   * be deleted by a failed send.
   */
  path: string;
  /** Optional caption (image/video/document only). */
  caption?: string;
  /** Original file name — surfaced to the recipient for documents. */
  filename?: string;
  replyToId?: string;
  /** A02, WhatsApp extras: send the picture as a sticker, or the recording as a voice message. */
  sticker?: boolean;
  voice?: boolean;
}

interface ReplyDraft {
  /** Internal UUID of the message being replied to — sent back through onSend. */
  id: string;
  authorLabel: string;
  preview: string;
}

// Mirrors the chat-media bucket's allowed_mime_types (migration 023) for
// the file picker so unsupported files are rejected before upload rather
// than failing with a confusing Storage error. Audio has no picker — it's
// captured via the recorder.
export type AttachMenuItem = "photo" | "video" | "audio" | "document" | "voiceNote" | "mediaLibrary";

/**
 * Attach-menu entries per channel. Instagram gets no voice note (the
 * recorder only produces Ogg/Opus, which Meta's Instagram API refuses:
 * audio must be aac/m4a/wav/mp4) and no media library (library files are
 * not checked against Instagram's formats).
 */
/**
 * The composer's assist state after a conversation switch (null when the
 * conversation is unchanged): suggestions panel closed, no suggestion id, no
 * text carried over to the next customer.
 */
export function assistResetOnSwitch(
  shownFor: string,
  conversationId: string,
): { suggestionsOpen: false; aiSuggestionId: null; text: "" } | null {
  return shownFor === conversationId ? null : { suggestionsOpen: false, aiSuggestionId: null, text: "" };
}

export function attachMenuItems(isInstagram: boolean, isWebchat = false, isMessenger = false): AttachMenuItem[] {
  // Messenger (v2.3-f): an audio file, no voice note (Ogg) and no media library, for Instagram's reasons.
  if (isMessenger) return ["photo", "video", "audio", "document"];
  // Website chat (v1.2-w3): photos and PDFs only (src/lib/webchat/capabilities.ts).
  if (isWebchat) return ["photo", "document"];
  return isInstagram
    ? ["photo", "video", "document"]
    : ["photo", "video", "document", "voiceNote", "mediaLibrary"];
}

/** What Instagram accepts (Phase 11): png/jpeg, video, PDF. */
const INSTAGRAM_PICKER_ACCEPT: Record<"image" | "video" | "document", string> = {
  image: "image/png,image/jpeg",
  video: "video/mp4,video/3gpp",
  document: "application/pdf",
};

const PICKER_ACCEPT: Record<"image" | "video" | "document", string> = {
  image: "image/png,image/jpeg,image/webp",
  video: "video/mp4,video/3gpp",
  document:
    "application/pdf,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-powerpoint,application/vnd.openxmlformats-officedocument.presentationml.presentation,text/plain",
};

/** For draft ids: only this page ever compares them. */
let draftCount = 0;

/** One draft as a message. The quoted message goes with the first of several files only. */
function draftPayload(draft: MediaDraft, replyToId?: string): SendMediaPayload {
  return {
    kind: draft.kind,
    mediaUrl: draft.mediaUrl,
    path: draft.path,
    // Audio takes no caption (Meta rejects it). Everything else: the
    // trimmed caption, or undefined when blank.
    caption: draft.kind === "audio" || draft.sticker ? undefined : draft.caption.trim() || undefined,
    filename: draft.kind === "document" ? draft.filename : undefined,
    replyToId,
    ...(draft.sticker ? { sticker: true } : {}),
    ...(draft.voice ? { voice: true } : {}),
  };
}

interface MessageComposerProps {
  conversationId: string;
  /**
   * v1.1-f (INBOX_COLLISION_ENABLED): teammates typing in this chat and the typing pings. Absent
   * while the switch is off, and then every path below is exactly as before.
   */
  collision?: { typing: PresenceOther[]; onTyping: () => void; onStopTyping: () => void };
  sessionExpired: boolean;
  /**
   * A02 (INBOX_COMPOSER_TOOLS_ENABLED): several files with drop and paste, smaller photos, the link
   * preview card and the files of saved replies. Absent: the composer is exactly as before.
   */
  composerTools?: boolean;
  /**
   * `aiSuggestionId`: the text started as an AI suggested reply (recorded after the send).
   * `linkPreview`: ask WhatsApp to show the link's preview. Resolves true only when the send worked.
   */
  onSend: (text: string, replyToId?: string, aiSuggestionId?: string, linkPreview?: boolean) => Promise<boolean>;
  /** Resolves true only when the send worked: a failed or unclear answer is false. */
  onSendMedia: (payload: SendMediaPayload) => Promise<boolean>;
  onSendInteractive: (payload: InteractiveMessagePayload, replyToId?: string) => void;
  onOpenTemplates: () => void;
  replyTo?: ReplyDraft | null;
  onClearReply?: () => void;
  /**
   * The conversation's channel (from the row). On Instagram the composer
   * offers text, png/jpeg, audio, video and PDF only, counts the 1000-byte
   * limit and shows the Instagram reply window instead of the 24h template
   * hint. The server re-checks every send.
   */
  channel?: ConversationChannel;
  /** Instagram: the customer's last message (ISO), for the window banner. */
  lastCustomerAt?: string | null;
  /** Instagram: the session clock (ms), so the banner ticks with the thread. */
  now?: number;
  /** Instagram and Messenger, each its own: Meta approved the Human Agent feature (staff replies up to 7 days). */
  humanAgentEnabled?: boolean;
  /** Messenger: anything but 'open' makes the chat read-only, with its sentence; 'loading' has none yet. */
  messengerReply?: MessengerReply;
  /**
   * Suggested replies are on for this workspace and member: the ✨ button
   * opens up to three options to review instead of the single AI draft.
   */
  assistSuggest?: boolean;
  /** Extra tools for the toolbar row beside Remind / Schedule (pause automations). */
  toolbarExtra?: React.ReactNode;
  /**
   * Reply / Note tabs: with it, a Note tab posts an internal note into the
   * thread (never sent to the customer). Resolves false when it was refused.
   */
  onAddNote?: (body: string) => Promise<boolean>;
  /** WhatsApp: share a place (Attach or + > Location). */
  onSendLocation?: (location: SendLocationPayload, replyToId?: string) => void;
  /** WhatsApp extras (A02, 244 and 226): send contact cards; stickers and voice messages come with it. Absent: none of them. */
  onSendContacts?: (payload: SendContactsPayload, replyToId?: string) => void;
  /** A03 (235), WhatsApp: the name customers see above the text; the text may be that much shorter. */
  customerName?: string | null;
  /** A02 (209): tell the customer that a reply is being written. */
  customerTyping?: boolean;
  /** The thread shows reminders in its own banner; the follow-up bar keeps scheduled replies. */
  remindersInBanner?: boolean;
  /** A04 (218), features.schedule_tools: scheduled messages can repeat, pause, change and be duplicated. */
  scheduleTools?: boolean;
  /** The AI assistant (Khaga), shown at the end of the toolbar; a function receives the AI helpers it may offer. */
  aiControl?: React.ReactNode | ((tools: ComposerAiTools) => React.ReactNode);
  /** The chat's contact, for + > New order / New quote / New deal (hidden without it). */
  contact?: ComposerContact | null;
  /** A03 (205): the typed text of each open chat, kept in memory by the inbox for the chats in tabs. */
  typedTexts?: Map<string, TypedText>;
  /** A03 (205): lets the R shortcut start a reply. */
  actionsRef?: React.Ref<ComposerActions>;
  /** A03 (235): the box is for a reply now, at the start and after a note, so a refused text can come back. Must be stable. */
  onReplyMode?: (conversationId: string) => void;
  /** A03 (235): the box of this chat goes away with these words in it. Must be stable. */
  onLeave?: (conversationId: string, text: string) => void;
}

/** What was typed and not sent; a note stays a note, so it can never come back as a reply to the customer. */
export interface TypedText {
  text: string;
  note: boolean;
  /** A note on its way from this chat: ends with its words when it was not saved, else with null. */
  saving?: Promise<string | null>;
}

export interface ComposerActions {
  /** `text`: put in the box, for a chat whose box is empty. */
  writeReply: (text?: string) => void;
  /** A refused text comes back into the reply box; false while that has other words or a note is being written. */
  takeBack: (text: string) => boolean;
}

function formatDuration(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}:${s.toString().padStart(2, "0")}`;
}

/** Worker that encodes mic input to Ogg/Opus entirely in the browser
 *  (vendored from opus-recorder into /public). Recording client-side in a
 *  Meta-accepted format means no server ffmpeg / transcode step. */
const OPUS_ENCODER_PATH = "/opus/encoderWorker.min.js";

export function MessageComposer({
  conversationId,
  collision,
  sessionExpired,
  composerTools = false,
  onSend,
  onSendMedia,
  onSendInteractive,
  onOpenTemplates,
  replyTo,
  onClearReply,
  channel = "whatsapp",
  lastCustomerAt = null,
  now,
  humanAgentEnabled = false,
  messengerReply = "off",
  assistSuggest = false,
  toolbarExtra,
  onAddNote,
  onSendLocation,
  onSendContacts,
  customerName = null,
  customerTyping = false,
  remindersInBanner = false,
  scheduleTools = false,
  aiControl,
  contact = null,
  typedTexts,
  actionsRef,
  onReplyMode,
  onLeave,
}: MessageComposerProps) {
  const t = useTranslations("Inbox.composer");
  const tAssist = useTranslations("AiAssist");
  const tGate = useTranslations("GatedButton");
  const tc = useTranslations("Inbox.channel");
  const tm = useTranslations("Inbox.messenger");
  const isInstagram = channel === "instagram";
  // Website chat (v1.2-w3): no window, no templates and none of WhatsApp's tools (capabilities.ts).
  const isWebchat = channel === "webchat";
  const isMessenger = channel === "messenger";
  const isWhatsApp = channel === "whatsapp";
  /** Text and files only: no templates, links, products, AI or schedule in the menus. */
  const plainTools = isWebchat || isMessenger;
  // Messenger (v2.3-f) without sending (its switch is off, or its Page is broken): the reply box is one calm line, notes work.
  const cannotReply = isMessenger && messengerReply !== "open";
  // Instagram: 24h standard window, then (only where Meta approved the Human
  // Agent feature, which the server checks) staff replies up to 7 days.
  // Messenger has the same hours; its Human Agent approval is another one.
  const igBanner = isInstagram || isMessenger
    ? (isMessenger ? messengerWindowBanner : instagramWindowBanner)(lastCustomerAt ? new Date(lastCustomerAt) : null, humanAgentEnabled, new Date(now ?? Date.now()))
    : null;
  const windowClosed = cannotReply ? true : isWebchat ? false : igBanner ? igBanner.kind === "closed" : sessionExpired;

  const [text, setText] = useState(() => typedTexts?.get(conversationId)?.text ?? "");
  // Reply goes to the customer; Note posts an internal note into the thread.
  const [mode, setMode] = useState<"reply" | "note">(() => (typedTexts?.get(conversationId)?.note ? "note" : "reply"));
  /** What this composer kept last: another entry means the chat was opened again since. */
  const keptHere = useRef<TypedText | null>(null);
  useEffect(() => {
    keptHere.current = { ...typedTexts?.get(conversationId), text, note: mode === "note" };
    typedTexts?.set(conversationId, keptHere.current);
  }, [typedTexts, conversationId, text, mode]);
  useEffect(() => () => onLeave?.(conversationId, keptHere.current?.text ?? ""), [conversationId, onLeave]);
  // A note was still being saved when the member came back: only when it fails do its words return, as a note.
  const [savingNote] = useState(() => typedTexts?.get(conversationId)?.saving);
  useEffect(() => {
    let left = false;
    void savingNote?.then((words) => {
      if (left || !words || textareaRef.current?.value) return;
      setMode("note");
      setText(words);
    });
    return () => {
      left = true;
    };
  }, [savingNote]);
  const noteMode = mode === "note" && !!onAddNote;
  /** The read-only line stands where the reply box and its tools would be; until the reason is known, a disabled box. */
  const replyOff = cannotReply && messengerReply !== "loading" && !noteMode;
  const [locationOpen, setLocationOpen] = useState(false);
  const [contactsOpen, setContactsOpen] = useState(false);
  const tExtras = useTranslations("Inbox.extras");
  const extrasOn = !!onSendContacts;
  // "/" quick replies: open while the draft is a slash command, until Escape.
  const [slashIndex, setSlashIndex] = useState(0);
  const [slashDismissed, setSlashDismissed] = useState<string | null>(null);
  const slash = !noteMode && slashDismissed !== text ? slashQuery(text) : null;
  const quickReplyList = useQuickReplyList(slash !== null);
  const slashMatches = useMemo(
    () => (slash !== null && quickReplyList ? matchQuickReplies(quickReplyList, slash) : []),
    [slash, quickReplyList],
  );
  // Instagram caps a message at 1000 UTF-8 bytes (checked again on the server).
  const textBytes = isInstagram ? utf8Bytes(text.trim()) : 0;
  const overInstagramLimit = isInstagram && textBytes > INSTAGRAM_LIMITS.textBytes;
  // WhatsApp caps a text message at 4096 characters, the name above it included (A03, 235); website chat at 4000; Messenger at 1999.
  const sentName = isWhatsApp ? customerName : null;
  const textMax = isWebchat ? WEBCHAT_MAX_TEXT : isMessenger ? MESSENGER_LIMITS.textChars : customerNameTextLimit(sentName);
  const textChars = isInstagram ? 0 : text.trim().length;
  const overWhatsAppLimit = textChars > textMax;
  const [sending, setSending] = useState(false);
  const [drafting, setDrafting] = useState(false);
  // Suggested replies panel, and the suggestion the current text came from.
  const [suggestionsOpen, setSuggestionsOpen] = useState(false);
  const [suggestionsKey, setSuggestionsKey] = useState(0);
  const [aiSuggestionId, setAiSuggestionId] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  // The composer is reused across conversations: on a switch, close the
  // suggestions panel (an open panel would otherwise generate, and spend
  // tokens, for the next conversation unasked) and drop the text and the
  // suggestion it came from, so one conversation's reply is never sent to
  // another customer.
  const [composerConversationId, setComposerConversationId] = useState(conversationId);
  const reset = assistResetOnSwitch(composerConversationId, conversationId);
  if (reset) {
    setComposerConversationId(conversationId);
    setSuggestionsOpen(reset.suggestionsOpen);
    setAiSuggestionId(reset.aiSuggestionId);
    setText(reset.text);
    setMode("reply");
  }

  // Interactive-message builder dialog + quick-reply picker.
  const [interactiveOpen, setInteractiveOpen] = useState(false);
  const { account, profile, accountId } = useAuth();
  // The conversation open now, for async work that must not land in another chat.
  const conversationIdRef = useRef(conversationId);
  useEffect(() => {
    conversationIdRef.current = conversationId;
    return () => {
      conversationIdRef.current = "";
    };
  }, [conversationId]);

  // v1.1-f: the one-time "a teammate is typing" warning on Send. Shown once; a second Send (or
  // "Send anyway") goes through. Cleared when the chat changes or nobody is typing any more.
  const [collisionGate, setCollisionGate] = useState<CollisionGate>(GATE_OPEN);
  const collisionWarn = collisionGate.warn;
  const collisionTypingCount = collision?.typing.length ?? 0;
  useEffect(() => {
    setCollisionGate(GATE_OPEN);
  }, [conversationId]);
  useEffect(() => {
    setCollisionGate((gate) => collisionOnTypingCount(gate, collisionTypingCount));
  }, [collisionTypingCount]);
  const tInteractive = useTranslations("Interactive");
  const [interactivePayload, setInteractivePayload] =
    useState<InteractiveMessagePayload>(blankButtonsPayload);
  const [savingQuickReply, setSavingQuickReply] = useState(false);
  const [quickReplyOpen, setQuickReplyOpen] = useState(false);
  const [sendFormOpen, setSendFormOpen] = useState(false);
  const [paymentLinkOpen, setPaymentLinkOpen] = useState(false);
  const [storefrontLinkOpen, setStorefrontLinkOpen] = useState(false);
  const [sendProductOpen, setSendProductOpen] = useState(false);
  const [mediaLibraryOpen, setMediaLibraryOpen] = useState(false);
  const [recordOpen, setRecordOpen] = useState<ComposerRecord | null>(null);
  const attachItems = attachMenuItems(isInstagram, isWebchat, isMessenger);

  // Media attachment state. `drafts` holds uploaded-but-not-yet-sent
  // attachments (one at most without composerTools); `busy` covers the
  // upload/transcode window.
  // They belong to one chat: the thread gives each chat a new composer (its key).
  const [drafts, setDrafts] = useState<MediaDraft[]>([]);
  const draft = composerTools ? null : drafts[0] ?? null;
  const [uploading, setBusy] = useState(false);
  // composerTools: files still being made smaller or uploaded.
  const [adding, setAdding] = useState(0);
  // The files being added now, one after the other in the order they were given. Cancel starts a new one.
  const addingRef = useRef({ count: 0, cancelled: false, last: Promise.resolve() });
  const busy = uploading || adding > 0;
  const imageInputRef = useRef<HTMLInputElement>(null);
  const videoInputRef = useRef<HTMLInputElement>(null);
  const documentInputRef = useRef<HTMLInputElement>(null);
  const audioInputRef = useRef<HTMLInputElement>(null);
  const stickerInputRef = useRef<HTMLInputElement>(null);
  // The drafts as they are now, for async work and the unmount cleanup,
  // which can't read render state. Written only by changeDrafts.
  const draftsRef = useRef<MediaDraft[]>([]);
  const changeDrafts = useCallback((change: (list: MediaDraft[]) => MediaDraft[]) => {
    draftsRef.current = change(draftsRef.current);
    setDrafts(draftsRef.current);
  }, []);
  // Drafts of a Send that is still going on: they go to their own chat even when the agent opens another one.
  const queuedRef = useRef<ReadonlySet<string>>(new Set());

  // Best-effort GC of a staged object the user never sent. Fire-and-forget.
  const removeStaged = useCallback((path: string | undefined) => {
    if (!path) return;
    void deleteAccountMedia(CHAT_MEDIA_BUCKET, path).catch(() => {});
  }, []);

  // Voice recording state. The recorder encodes Ogg/Opus in-browser
  // (opus-recorder) so there's no server-side transcode.
  const [recording, setRecording] = useState(false);
  const [recordSeconds, setRecordSeconds] = useState(0);
  const recorderRef = useRef<import("opus-recorder").default | null>(null);
  const cancelledRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // Viewers (read-only role) can browse the inbox but never send.
  // For solo users this is always true — single-owner accounts pass
  // every capability — so the disabled branch is a no-op there.
  const canSend = useCan("send-messages");
  const mayAssist = useFeature("ai.assist");
  const mayCheckout = useFeature("commerce.checkout");
  // v3.2-a: a custom role without the shop or the forms does not get their entries in the + menu.
  const { isOpen, limited } = useAreaAccess();
  const canPay = useCan("send-messages", "shop");
  const readOnly = !canSend;
  const nameLine = sentName !== null && !noteMode && !windowClosed && !readOnly;
  // Translation (an assistant feature, off until an admin turns it on): on request only.
  const translate = useAiTranslate(conversationId, !readOnly && !isMessenger);
  const tTranslate = useTranslations("AiStudio.translate");
  // Media (like free-form text) is only allowed inside the 24h window.
  const inputsDisabled = readOnly || windowClosed;
  // Dropped and pasted files: only where the attach menu works too.
  const takesFiles = composerTools && !inputsDisabled && !noteMode && !recording;
  const [dragging, setDragging] = useState(false);
  useNoStrayDrop(composerTools);
  const link = useLinkPreview(text, composerTools && channel === "whatsapp" && !inputsDisabled && !noteMode);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  // Tear down any live recording + timer on unmount so a mid-record
  // navigation doesn't leak the mic, and (below) GC staged-but-unsent
  // attachments so they don't orphan in the bucket.
  useEffect(() => {
    return () => {
      clearTimer();
      cancelledRef.current = true;
      // stop() releases the mic stream + audio context inside opus-recorder.
      void recorderRef.current?.stop().catch(() => {});
    };
  }, [clearTimer]);
  useEffect(() => {
    return () => {
      for (const d of draftsRef.current) if (!queuedRef.current.has(d.id)) removeStaged(d.path);
      draftsRef.current = draftsRef.current.filter((d) => queuedRef.current.has(d.id));
    };
  }, [conversationId, removeStaged]);

  const adjustHeight = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    // Grows from 1 to 6 lines (20px line + 16px padding), then scrolls.
    el.style.height = `${Math.min(el.scrollHeight, 6 * 20 + 16)}px`;
  }, []);

  // A text that came back with its tab gets its height; the R shortcut is a press on Reply.
  useEffect(() => {
    if (textareaRef.current?.value) adjustHeight();
  }, [adjustHeight]);
  useImperativeHandle(actionsRef, () => ({
    writeReply: (words) => {
      setMode("reply");
      if (words) setText(words);
      requestAnimationFrame(() => { adjustHeight(); textareaRef.current?.focus(); });
    },
    takeBack: (words) => {
      if (mode === "note") return false;
      // The same words may have stayed with the chat's tab.
      if (textareaRef.current?.value) return textareaRef.current.value === words;
      // In the box at once: a second refusal, or another chat, may come before the next render.
      if (textareaRef.current) textareaRef.current.value = words;
      if (keptHere.current) keptHere.current.text = words;
      setText(words);
      requestAnimationFrame(() => { adjustHeight(); textareaRef.current?.focus(); });
      return true;
    },
  }), [adjustHeight, mode]);
  useEffect(() => {
    if (mode === "reply") onReplyMode?.(conversationId);
  }, [mode, conversationId, onReplyMode]);

  // Polish (v1.3-g, off until an admin turns it on): the typed message rewritten in place. Never sends.
  const replaceDraft = useCallback((next: string) => {
    setText(next);
    requestAnimationFrame(() => { adjustHeight(); textareaRef.current?.focus(); });
  }, [adjustHeight]);
  const rewrite = useAiRewrite({ conversationId, offer: translate.rewrite, draft: text, onDraft: replaceDraft });
  const assistInMenu = translate.available || rewrite.available;

  const handleSend = useCallback(async () => {
    const trimmed = text.trim();
    if (noteMode) {
      if (!trimmed || sending || readOnly || !onAddNote) return;
      setSending(true);
      // The member may go to another tab and back before the answer: the note must not wait there to be added twice.
      let settle: (words: string | null) => void = () => undefined;
      const saving = new Promise<string | null>((resolve) => { settle = resolve; });
      typedTexts?.set(conversationId, { text: "", note: true, saving });
      let saved = false;
      try {
        saved = await onAddNote(trimmed);
        if (saved) {
          setText("");
          if (textareaRef.current) textareaRef.current.style.height = "auto";
        }
      } finally {
        const now = typedTexts?.get(conversationId);
        if (now?.saving === saving)
          typedTexts?.set(conversationId, saved || now.text ? { text: now.text, note: now.note } : { text, note: true });
        settle(saved ? null : text);
        setSending(false);
      }
      return;
    }
    const ids = composerTools ? drafts.map((d) => d.id) : [];
    if ((!trimmed && !ids.length) || sending || windowClosed) return;
    // Files still on their way would be left behind.
    // While recording the text box is hidden: Enter in a caption must not send it unseen.
    if (composerTools && (busy || readOnly || recording)) return;
    if (isInstagram && utf8Bytes(trimmed) > INSTAGRAM_LIMITS.textBytes) return;
    if (!isInstagram && trimmed.length > textMax) return;
    const gateDecision = collisionOnSend({
      enabled: !!collision,
      noteMode,
      typingCount: collision?.typing.length ?? 0,
      gate: collisionGate,
    });
    if (!gateDecision.send) {
      setCollisionGate(gateDecision.gate);
      return;
    }

    setSending(true);
    queuedRef.current = new Set(ids);
    let stoppedAt: string | null = null;
    try {
      let ok = true;
      if (trimmed) {
        const sent = link.preview
          ? onSend(trimmed, replyTo?.id, aiSuggestionId ?? undefined, true)
          : onSend(trimmed, replyTo?.id, aiSuggestionId ?? undefined);
        setText("");
        setAiSuggestionId(null);
        if (textareaRef.current) {
          textareaRef.current.style.height = "auto";
        }
        if (ids.length) ok = await sent;
      }
      if (collision) {
        collision.onStopTyping();
        setCollisionGate(gateDecision.gate);
      }
      // One request per file, in order, up to the first that failed or is unclear. A file leaves the list
      // before its request, so nothing is ever sent twice. onSendMedia is the one of this chat throughout.
      let quote = trimmed ? undefined : replyTo?.id;
      if (quote && ids.length) onClearReply?.();
      for (const id of ids) {
        if (!ok) break;
        const next = draftsRef.current.find((d) => d.id === id);
        if (!next) continue; // removed while it waited
        changeDrafts((list) => list.filter((d) => d.id !== id));
        ok = await onSendMedia(draftPayload(next, quote));
        if (!ok) stoppedAt = next.filename;
        quote = undefined;
      }
    } finally {
      const left = draftsRef.current.filter((d) => queuedRef.current.has(d.id));
      queuedRef.current = new Set();
      // The file it stopped at failed or is unclear: named, so that it is looked at before it is sent again.
      const stopped = stoppedAt === null ? undefined : t("filesStoppedAt", { name: stoppedAt });
      const more = stopped ? { description: stopped } : undefined;
      if (conversationIdRef.current === conversationId) {
        if (left.length) toast.warning(t("filesKept", { count: left.length }), more);
      } else if (left.length) {
        // The agent has left the chat: no composer to keep them in.
        for (const d of left) removeStaged(d.path);
        changeDrafts((list) => list.filter((d) => !left.includes(d)));
        toast.error(t("filesNotSent", { count: left.length }), more);
      } else if (stopped) {
        toast.error(stopped);
      }
      setSending(false);
    }
  }, [text, sending, windowClosed, isInstagram, textMax, onSend, replyTo?.id, aiSuggestionId, noteMode, readOnly, onAddNote, typedTexts, collision, collisionGate,
    composerTools, drafts, busy, recording, link.preview, onSendMedia, onClearReply, changeDrafts, removeStaged, conversationId, t]);

  const pickSlashRef = useRef<(qr: QuickReply) => void>(() => {});
  const handleKeyDown = useCallback(
    (e: KeyboardEvent<HTMLTextAreaElement>) => {
      if (slash !== null) {
        if (e.key === "Escape") {
          e.preventDefault();
          setSlashDismissed(text);
          return;
        }
        if (slashMatches.length > 0 && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
          e.preventDefault();
          setSlashIndex((i) => (i + (e.key === "ArrowDown" ? 1 : slashMatches.length - 1)) % slashMatches.length);
          return;
        }
        if (slashMatches.length > 0 && (e.key === "Enter" || e.key === "Tab") && !e.shiftKey && !e.nativeEvent.isComposing) {
          e.preventDefault();
          pickSlashRef.current(slashMatches[Math.min(slashIndex, slashMatches.length - 1)]);
          return;
        }
      }
      if (shouldSendOnEnter(e.nativeEvent, window.matchMedia('(pointer: coarse)').matches)) {
        e.preventDefault();
        handleSend();
      }
    },
    [handleSend, slash, slashMatches, slashIndex, text]
  );

  const handleChange = useCallback(
    (e: React.ChangeEvent<HTMLTextAreaElement>) => {
      setText(e.target.value);
      setSlashIndex(0);
      // Clearing the box drops the link to an AI suggestion.
      if (!e.target.value.trim()) setAiSuggestionId(null);
      adjustHeight();
      // v1.1-f: tell teammates this member is typing a reply (never for internal notes).
      if (collision && !noteMode) {
        if (e.target.value.trim()) collision.onTyping();
        else collision.onStopTyping();
      }
      if (customerTyping && !noteMode && e.target.value.trim()) tellCustomerTyping(conversationId);
    },
    [adjustHeight, collision, noteMode, customerTyping, conversationId]
  );

  // Ask the AI assistant for a suggested reply and drop it into the
  // composer for the agent to edit + send. Read-only server-side —
  // nothing is sent until the agent hits Send.
  const handleDraft = useCallback(async () => {
    if (drafting) return;
    setDrafting(true);
    try {
      const res = await authFetch("/api/ai/draft", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ conversation_id: conversationId }),
      });
      const data = await res.json().catch(() => ({}));
      // A health or sensitive question, or a withheld draft: staff reply themselves.
      if (data.code === "route_to_staff") {
        toast.warning(tAssist("draftRouteToStaff"));
        return;
      }
      if (data.code === "guard_blocked") {
        toast.warning(tAssist("draftWithheld"));
        return;
      }
      if (!res.ok) {
        if (data.code === "ai_not_configured") {
          toast.error(t("aiNotConfigured"));
        } else if (data.code === "ai_disabled") {
          toast.error(tAssist("aiDisabled"));
        } else {
          toast.error(data.error ?? t("draftFailed"));
        }
        return;
      }
      const draftText = typeof data.draft === "string" ? data.draft.trim() : "";
      if (!draftText) {
        toast.error(t("draftEmpty"));
        return;
      }
      setText(draftText);
      setAiSuggestionId(null);
      // Let the textarea grow to fit and drop the cursor at the end so
      // the agent can tweak immediately.
      requestAnimationFrame(() => {
        adjustHeight();
        const el = textareaRef.current;
        if (el) {
          el.focus();
          el.setSelectionRange(el.value.length, el.value.length);
        }
      });
    } catch {
      toast.error(t("aiUnreachable"));
    } finally {
      setDrafting(false);
    }
  }, [drafting, conversationId, adjustHeight, t, tAssist]);

  // ✨ with suggested replies on: open (or refresh) the options panel.
  const handleSuggest = useCallback(() => {
    setSuggestionsKey((k) => k + 1);
    setSuggestionsOpen(true);
  }, []);

  // "Use" puts the option in the box for the agent to edit; nothing is sent.
  const applySuggestion = useCallback((option: ReplyOptionView) => {
    setText(option.text);
    setAiSuggestionId(option.suggestionId);
    setSuggestionsOpen(false);
    requestAnimationFrame(() => {
      adjustHeight();
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
      }
    });
  }, [adjustHeight]);

  const insertAtCaret = useCallback((insert: string) => {
    const el = textareaRef.current;
    const start = el?.selectionStart ?? text.length;
    const end = el?.selectionEnd ?? start;
    setText((prev) => prev.slice(0, start) + insert + prev.slice(end));
    requestAnimationFrame(() => {
      adjustHeight();
      const node = textareaRef.current;
      if (node) {
        node.focus();
        node.setSelectionRange(start + insert.length, start + insert.length);
      }
    });
  }, [text.length, adjustHeight]);

  // ---- Attachments ---------------------------------------------------

  const acceptOf = useCallback(
    (kind: ComposerMediaKind): string =>
      isMessenger ? MESSENGER_ACCEPT[kind]
        : kind === "audio" ? ""
        : isWebchat
        ? kind === "image" ? WEBCHAT_IMAGE_TYPES.join(",") : kind === "document" ? WEBCHAT_PDF : ""
        : (isInstagram ? INSTAGRAM_PICKER_ACCEPT : PICKER_ACCEPT)[kind],
    [isInstagram, isMessenger, isWebchat],
  );

  /** What this channel sends the file as, or why it does not take it. Without `picked` (a dropped file) its type decides. */
  const checkFile = useCallback(
    (picked: ComposerMediaKind | undefined, type: string, size: number): { kind: ComposerMediaKind } | { error: string } => {
      let kind = picked ?? (["image", "video", "audio", "document"] as const).find((k) => type && acceptOf(k).split(",").includes(type));
      // Per-kind ceiling mirrors Meta's caps (image 5 MB, etc.) so we
      // reject before upload rather than orphaning an object that Meta
      // would then refuse at send.
      if (isMessenger && kind && !acceptOf(kind).split(",").includes(type)) return { error: t("fileTypeNotAllowed") };
      if (isInstagram && !instagramMediaAllowed(type, size).ok) return { error: tc("notOnChannel") };
      if (isWebchat) {
        const allowed = webchatFileAllowed(type, size, "agent");
        if (!allowed.ok) return { error: tc("webchatFileTypes") };
        // The file's own type decides photo or PDF, whichever button picked it (the server checks they match).
        kind = allowed.type;
      }
      // A library file may be a photo type this channel refuses (a GIF on WhatsApp).
      if (!kind || (composerTools && kind === "image" && !acceptOf("image").split(",").includes(type))) return { error: t("fileTypeNotAllowed") };
      const max = MEDIA_MAX_BYTES_BY_KIND[kind];
      if (size > max) {
        return {
          error: t("fileTooLarge", {
            size: (size / 1024 / 1024).toFixed(1),
            kind: t(`mediaKind.${kind}`),
            max: Math.round(max / 1024 / 1024),
          }),
        };
      }
      return { kind };
    },
    [acceptOf, composerTools, isInstagram, isMessenger, isWebchat, t, tc],
  );

  const addDraft = useCallback(
    (added: Omit<MediaDraft, "id" | "caption"> & { caption?: string }) => {
      // The agent moved on while it was uploaded: never into another customer's chat.
      if (conversationIdRef.current !== conversationId) {
        removeStaged(added.path);
        return;
      }
      const next: MediaDraft = { caption: "", ...added, id: String(++draftCount) };
      if (!composerTools) {
        // Replacing an existing draft? GC the previous object.
        for (const d of draftsRef.current) removeStaged(d.path);
        changeDrafts(() => [next]);
        return;
      }
      changeDrafts((list) => [...list, next]);
    },
    [changeDrafts, composerTools, conversationId, removeStaged],
  );

  /** How many more files fit; says so when there is no room for `wanted`. */
  const roomFor = useCallback(
    (wanted: number): number => {
      if (!composerTools) return 1;
      const room = Math.max(0, DRAFTS_MAX - draftsRef.current.length - addingRef.current.count);
      if (wanted > room) toast.error(t("tooManyFiles", { max: DRAFTS_MAX }));
      return room;
    },
    [composerTools, t],
  );

  /** One message for each reason, with the names of the files left out. */
  const reportSkipped = useCallback((skipped: { name: string; reason: string }[]) => {
    for (const reason of new Set(skipped.map((s) => s.reason))) {
      toast.error(reason, { description: skipped.filter((s) => s.reason === reason).map((s) => s.name).join(", ") });
    }
  }, []);

  // Upload a captured file to chat-media and stage it as a draft.
  const stageUpload = useCallback(
    async (picked: ComposerMediaKind, file: File) => {
      const checked = checkFile(picked, file.type, file.size);
      if ("error" in checked) {
        toast.error(checked.error);
        return;
      }
      setBusy(true);
      try {
        const { publicUrl, path } = await uploadAccountMedia(CHAT_MEDIA_BUCKET, file);
        addDraft({ kind: checked.kind, mediaUrl: publicUrl, path, filename: file.name });
      } catch (err) {
        toast.error(err instanceof Error ? err.message : t("uploadFailed"));
      } finally {
        setBusy(false);
      }
    },
    [addDraft, checkFile, t],
  );

  // composerTools (and a sticker without them): picked, dropped, pasted or recorded files, one after the other over all of them: they keep
  // their order, and only one photo at a time is open in memory.
  const addFiles = useCallback(
    (files: File[], picked?: ComposerMediaKind | "sticker") => {
      const list = files.slice(0, roomFor(files.length));
      if (!list.length) return;
      const batch = addingRef.current;
      const count = (by: number) => {
        batch.count += by;
        if (!batch.cancelled) setAdding(batch.count);
      };
      const run = async () => {
        const skipped: { name: string; reason: string }[] = [];
        for (const original of list) {
          if (batch.cancelled) return;
          try {
            if (picked === "sticker") {
              const made = await toSticker(original);
              if (typeof made === "string") {
                skipped.push({ name: original.name, reason: made === "unreadable" ? t("fileTypeNotAllowed") : tExtras(made === "too_large" ? "refused.sticker_too_large" : "stickerNeedsWebp") });
              } else if (!batch.cancelled && conversationIdRef.current === conversationId) {
                const { publicUrl, path } = await uploadAccountMedia(CHAT_MEDIA_BUCKET, made);
                if (batch.cancelled) removeStaged(path);
                else addDraft({ kind: "image", mediaUrl: publicUrl, path, filename: made.name, sticker: true });
              }
              continue;
            }
            // A photo goes by its type and may be made smaller; anything else picked goes as it is.
            const kept = picked !== undefined && picked !== "image";
            const moving = !kept && channel === "whatsapp" && (await isMovingWebp(original));
            const file = kept || moving ? original : await shrinkPhoto(original, MEDIA_MAX_BYTES_BY_KIND.image, acceptOf("image"));
            const checked = moving ? { error: t("fileTypeNotAllowed") } : checkFile(kept ? picked : undefined, file.type, file.size);
            if ("error" in checked) skipped.push({ name: original.name, reason: checked.error });
            else if (!batch.cancelled && conversationIdRef.current === conversationId) {
              const { publicUrl, path } = await uploadAccountMedia(CHAT_MEDIA_BUCKET, file);
              if (batch.cancelled) removeStaged(path);
              // Only the recorder gives audio here.
              else addDraft({ kind: checked.kind, mediaUrl: publicUrl, path, filename: file.name, ...(picked === "audio" && extrasOn ? { voice: true } : {}) });
            }
          } catch (err) {
            skipped.push({ name: original.name, reason: err instanceof Error ? err.message : t("uploadFailed") });
          } finally {
            count(-1);
          }
        }
        if (!batch.cancelled) reportSkipped(skipped);
      };
      count(list.length);
      batch.last = batch.last.then(run);
    },
    [acceptOf, addDraft, channel, checkFile, conversationId, extrasOn, removeStaged, reportSkipped, roomFor, t, tExtras],
  );

  const cancelAdding = useCallback(() => {
    addingRef.current.cancelled = true;
    addingRef.current = { count: 0, cancelled: false, last: Promise.resolve() };
    setAdding(0);
    textareaRef.current?.focus();
  }, []);

  const handlePicked = useCallback(
    (kind: ComposerMediaKind, files: FileList | null) => {
      const list = Array.from(files ?? [], (file) => (isMessenger ? messengerFile(file) : file));
      if (composerTools) addFiles(list, kind);
      else if (list[0]) void stageUpload(kind, list[0]);
    },
    [addFiles, composerTools, isMessenger, stageUpload],
  );

  // A saved reply's files: library files, so no staged path (the library owns them).
  const addReplyFiles = useCallback(
    (files: QuickReplyFile[]) => {
      const skipped: { name: string; reason: string }[] = [];
      let room = roomFor(0);
      for (const file of files) {
        const checked = file.available === false ? { error: t("fileNotAvailable") } : checkFile(file.kind, file.content_type, file.byte_size);
        if ("error" in checked) skipped.push({ name: file.filename, reason: checked.error });
        else if (room-- <= 0) skipped.push({ name: file.filename, reason: t("tooManyFiles", { max: DRAFTS_MAX }) });
        else addDraft({ kind: checked.kind, mediaUrl: file.url, path: "", filename: file.filename });
      }
      reportSkipped(skipped);
    },
    [addDraft, checkFile, reportSkipped, roomFor, t],
  );

  // Handlers on the composer's own box: windows opened from it are React children too, and keep their drops.
  const own = (e: React.SyntheticEvent) => e.currentTarget.contains(e.target as Node);
  const fileDrop: React.HTMLAttributes<HTMLDivElement> = !takesFiles ? {} : {
    onDragOver: (e) => {
      if (!own(e) || !dragsFiles(e.dataTransfer)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
      setDragging(true);
    },
    onDragLeave: (e) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
    },
    onDrop: (e) => {
      setDragging(false);
      if (!own(e) || !dragsFiles(e.dataTransfer)) return;
      e.preventDefault();
      addFiles(Array.from(e.dataTransfer.files, (file) => (isMessenger ? messengerFile(file) : file)));
    },
    onPaste: (e) => {
      const files = own(e) ? pastedFiles(e.clipboardData) : [];
      if (!files.length) return;
      e.preventDefault();
      addFiles(isMessenger ? files.map(messengerFile) : files);
    },
  };

  // ---- Interactive message + quick replies --------------------------

  const openInteractiveBuilder = useCallback(
    (seed?: InteractiveMessagePayload) => {
      setInteractivePayload(seed ?? blankButtonsPayload());
      setInteractiveOpen(true);
    },
    [],
  );

  const sendInteractive = useCallback(() => {
    const result = validateInteractivePayload(interactivePayload);
    if (!result.ok) {
      toast.error(result.error);
      return;
    }
    onSendInteractive(interactivePayload, replyTo?.id);
    setInteractiveOpen(false);
    onClearReply?.();
  }, [interactivePayload, onSendInteractive, replyTo?.id, onClearReply]);

  // Persist the current builder payload as a reusable interactive snippet.
  const saveAsQuickReply = useCallback(async () => {
    const result = validateInteractivePayload(interactivePayload);
    if (!result.ok) {
      toast.error(result.error);
      return;
    }
    const title = window
      .prompt(t("quickReplyNamePrompt"))
      ?.trim();
    if (!title) return;
    setSavingQuickReply(true);
    try {
      const res = await authFetch("/api/quick-replies", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title,
          kind: "interactive",
          interactive_payload: interactivePayload,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(data.error ?? t("quickReplySaveError"));
        return;
      }
      toast.success(t("quickReplySaved"));
    } catch {
      toast.error(t("quickReplySaveError"));
    } finally {
      setSavingQuickReply(false);
    }
  }, [interactivePayload, t]);

  // A picked quick reply: text fills the composer; interactive opens the
  // builder pre-filled so the agent can tweak before sending; a file is
  // attached with its caption.
  const handlePickQuickReply = useCallback(
    (qr: QuickReply) => {
      setQuickReplyOpen(false);
      if (qr.kind === "interactive" && qr.interactive_payload) {
        // Saved replies insert text on the other channels; interactive ones are WhatsApp-only.
        if (!isWhatsApp) {
          toast.error(isMessenger ? tm("notHere") : tc(isWebchat ? "notOnWebchat" : "notOnChannel"));
          return;
        }
        openInteractiveBuilder(qr.interactive_payload);
        return;
      }
      if (composerTools && qr.files?.length) addReplyFiles(qr.files);
      const media = qr.kind === "media" ? qr.media : null;
      if (media && !isWhatsApp) {
        toast.error(isMessenger ? tm("notHere") : tc(isWebchat ? "notOnWebchat" : "notOnChannel"));
        return;
      }
      const insert = (body: string) => {
        // A saved file waits as an attachment, like one picked from the media library.
        if (media) {
          if (roomFor(1) >= 1) addDraft({ kind: media.type, mediaUrl: media.url, path: "", filename: media.filename, caption: body });
          return;
        }
        // A reply of files only leaves the text as it is.
        if (!body) return;
        // Separate the snippet from any existing draft with a newline so the
        // words don't run together ("Thanks" + "we'll…" → "Thankswe'll…").
        setText((prev) =>
          prev && !/\s$/.test(prev) ? `${prev}\n${body}` : `${prev}${body}`,
        );
        requestAnimationFrame(() => {
          adjustHeight();
          const el = textareaRef.current;
          if (el) {
            el.focus();
            el.setSelectionRange(el.value.length, el.value.length);
          }
        });
      };
      // Customer details ({{first_name}} …) are filled into the draft only;
      // the agent sees and can edit the text before pressing Send.
      const raw = qr.content_text ?? "";
      const base = { contact, agentName: profile?.full_name, businessName: account?.name };
      if (!usesCustomVariables(raw)) {
        insert(fillQuickReplyVariables(raw, base));
        return;
      }
      const pickedFor = conversationId;
      void fillPickedQuickReply(raw, base, contact?.id ?? null, accountId).then(
        ({ text: body, customFailed }) => {
          // The agent moved on: never fill another customer's draft.
          if (conversationIdRef.current !== pickedFor) return;
          if (customFailed) toast.error(t("quickReplyVariablesError"));
          insert(body);
        },
      );
    },
    [
      openInteractiveBuilder,
      addReplyFiles,
      composerTools,
      adjustHeight,
      isMessenger,
      roomFor,
      addDraft,
      isWebchat,
      isWhatsApp,
      tc,
      tm,
      contact,
      profile?.full_name,
      account?.name,
      accountId,
      conversationId,
      t,
    ],
  );

  // A "/" pick replaces the slash command with the saved reply.
  useEffect(() => {
    pickSlashRef.current = (qr: QuickReply) => {
      setText("");
      setSlashIndex(0);
      handlePickQuickReply(qr);
    };
  });

  // ---- Voice recording (client-side Ogg/Opus, no server transcode) ---

  // The encoded Ogg/Opus file from opus-recorder → upload as an audio
  // draft. WhatsApp renders Ogg/Opus as a playable voice note.
  const finalizeRecording = useCallback(
    async (bytes: Uint8Array) => {
      // Uint8Array is a valid BlobPart at runtime; the cast sidesteps the
      // lib.dom ArrayBufferLike-vs-ArrayBuffer generic mismatch.
      const file = new File([bytes as unknown as BlobPart], `voice-${Date.now()}.ogg`, {
        type: "audio/ogg",
      });
      if (file.size === 0) return; // cancelled / empty take
      if (file.size > MEDIA_MAX_BYTES_BY_KIND.audio) {
        toast.error(t("recordingTooLong"));
        return;
      }
      if (composerTools) {
        addFiles([file], "audio");
        return;
      }
      setBusy(true);
      try {
        const { publicUrl, path } = await uploadAccountMedia(CHAT_MEDIA_BUCKET, file);
        addDraft({ kind: "audio", mediaUrl: publicUrl, path, filename: file.name, ...(extrasOn ? { voice: true } : {}) });
      } catch (err) {
        toast.error(err instanceof Error ? err.message : t("uploadFailed"));
      } finally {
        setBusy(false);
      }
    },
    [addDraft, addFiles, composerTools, extrasOn, t],
  );

  const voicePlayer = useVoicePlayer();
  const startRecording = useCallback(async () => {
    // Instagram and Messenger refuse the recorder's Ogg/Opus output; the menu hides the
    // entry, and this keeps any other caller from starting a doomed take.
    if (isInstagram || isMessenger || inputsDisabled || busy || recording || roomFor(1) < 1) return;
    if (!navigator.mediaDevices?.getUserMedia || typeof AudioContext === "undefined") {
      toast.error(t("recordingUnsupported"));
      return;
    }
    // The microphone must not record a voice note that is playing (A02).
    voicePlayer?.pause();
    try {
      // Lazy-load the encoder (≈400 KB worker) only when the user records,
      // keeping it out of the main bundle.
      const { default: Recorder } = await import("opus-recorder");
      const recorder = new Recorder({
        encoderPath: OPUS_ENCODER_PATH,
        numberOfChannels: 1,
        encoderApplication: 2048, // VOIP — tuned for speech
        encoderSampleRate: 48000,
        streamPages: false, // one callback with the complete file on stop
      });
      cancelledRef.current = false;
      recorder.ondataavailable = (bytes) => {
        if (cancelledRef.current) return;
        void finalizeRecording(bytes);
      };
      recorderRef.current = recorder;
      await recorder.start();
      setRecording(true);
      setRecordSeconds(0);
      timerRef.current = setInterval(() => setRecordSeconds((s) => s + 1), 1000);
    } catch {
      void recorderRef.current?.stop().catch(() => {});
      recorderRef.current = null;
      toast.error(t("microphoneDenied"));
    }
  }, [isInstagram, isMessenger, inputsDisabled, busy, recording, finalizeRecording, roomFor, t, voicePlayer]);

  const stopRecording = useCallback(() => {
    clearTimer();
    setRecording(false);
    void recorderRef.current?.stop().catch(() => {});
  }, [clearTimer]);

  const cancelRecording = useCallback(() => {
    cancelledRef.current = true;
    clearTimer();
    setRecording(false);
    void recorderRef.current?.stop().catch(() => {});
  }, [clearTimer]);

  // Auto-stop at the cap so a forgotten recording can't blow the
  // upload size limit.
  useEffect(() => {
    if (recording && recordSeconds >= MAX_RECORDING_SECONDS) {
      stopRecording();
    }
  }, [recording, recordSeconds, stopRecording]);

  // A media-library file becomes a draft with no staged path: the library
  // owns the object, so discarding or a failed send must not delete it.
  const handlePickLibraryMedia = useCallback(
    (media: PickedMedia) => {
      if (roomFor(1) < 1) return;
      // The library has checked its size (0 here); its type may still be one WhatsApp refuses.
      const checked = composerTools ? checkFile(media.kind, media.content_type, 0) : null;
      if (checked && "error" in checked) {
        reportSkipped([{ name: media.filename, reason: checked.error }]);
        return;
      }
      addDraft({ kind: media.kind, mediaUrl: media.url, path: "", filename: media.filename });
    },
    [addDraft, checkFile, composerTools, reportSkipped, roomFor],
  );

  // ---- Draft send / discard -----------------------------------------

  // Without composerTools: the one draft has its own Send.
  const sendDraft = useCallback(() => {
    if (!draft || busy || (isMessenger && windowClosed)) return;
    void onSendMedia(draftPayload(draft, replyTo?.id));
    // The object is now owned by the sent message — clear without GC.
    changeDrafts(() => []);
    onClearReply?.();
  }, [draft, busy, isMessenger, windowClosed, onSendMedia, replyTo?.id, onClearReply, changeDrafts]);

  // Discard GCs the staged object — it was uploaded but never sent.
  const discardDraft = useCallback((id: string) => {
    removeStaged(draftsRef.current.find((d) => d.id === id)?.path);
    changeDrafts((list) => list.filter((d) => d.id !== id));
  }, [changeDrafts, removeStaged]);

  const setCaption = useCallback((id: string, caption: string) => {
    changeDrafts((list) => list.map((d) => (d.id === id ? { ...d, caption } : d)));
  }, [changeDrafts]);

  // Reminders and scheduled replies: Schedule send sits in the tool row, the queue above the text box.
  const followUps = useFollowUps({
    hideReminders: remindersInBanner,
    scheduleTools,
    conversationId,
    channel: isInstagram ? "instagram" : "whatsapp",
    // Website chat (v1.2-w3): no scheduled replies (the server refuses them too).
    // Nor on Messenger (v2.3-f).
    scheduleHidden: isWebchat || isMessenger,
    draftText: text,
    readOnly,
    scheduleDisabled: windowClosed || overInstagramLimit,
    onScheduled: () => {
      // The member may be in another chat by now: what is kept for this one is stored, so it must not wait here to be sent again.
      if (typedTexts?.get(conversationId)?.text === text) typedTexts.set(conversationId, { text: "", note: false });
      setText("");
      setAiSuggestionId(null);
      if (textareaRef.current) textareaRef.current.style.height = "auto";
    },
    onLost: (words, fromComposer) => {
      const kept = typedTexts?.get(conversationId);
      // Never over something else the member typed here, and not into a chat that is open again: it no longer reads this.
      if (!kept || kept !== keptHere.current || kept.note || (!fromComposer && kept.text.trim())) return false;
      typedTexts?.set(conversationId, { ...kept, text: words });
      return true;
    },
  });

  // ---- Render --------------------------------------------------------

  return (
    <div className="studio-composer group/composer bg-card px-2 pt-0.5 pb-2 @md:px-4" data-support-area="inbox.composer" {...fileDrop}>
      {replyTo && !noteMode && (
        <div className="mb-2">
          <ReplyQuote
            authorLabel={replyTo.authorLabel}
            preview={replyTo.preview}
            onDismiss={onClearReply}
          />
        </div>
      )}
      {/* An open Instagram window shows as the thread header's chip; only a closed one shows here. */}
      {igBanner?.kind === "closed" && !noteMode && (
        <div
          data-instagram-window={isInstagram ? "closed" : undefined}
          data-messenger-window={isMessenger ? "closed" : undefined}
          className="studio-note mb-2 rounded-xl px-3.5 py-2.5 text-[13px]"
        >
          {isMessenger ? tm("windowClosed") : tc("windowClosed")}
        </div>
      )}
      {!drafts.length && !recording && !noteMode && followUps.list}
      {followUps.dialogs}
      {collision && collisionWarn && !noteMode && (
        <CollisionSendWarning
          names={collision.typing.map((o) => o.name)}
          count={collision.typing.length}
          onSendAnyway={() => void handleSend()}
          onCancel={() => setCollisionGate(GATE_OPEN)}
        />
      )}

      {!readOnly && <TranslationPanel state={translate} />}

      {suggestionsOpen && !readOnly && (
        <AiReplySuggestions
          key={`${conversationId}:${suggestionsKey}`}
          conversationId={conversationId}
          onUse={applySuggestion}
          onClose={() => setSuggestionsOpen(false)}
        />
      )}

      {/* Hidden file inputs driven by the attach menu. */}
      <input
        ref={imageInputRef}
        type="file"
        accept={acceptOf("image")}
        multiple={composerTools}
        className="hidden"
        onChange={(e) => {
          handlePicked("image", e.target.files);
          e.target.value = "";
        }}
      />
      <input
        ref={videoInputRef}
        type="file"
        accept={isMessenger ? MESSENGER_ACCEPT.video : (isInstagram ? INSTAGRAM_PICKER_ACCEPT : PICKER_ACCEPT).video}
        multiple={composerTools}
        className="hidden"
        onChange={(e) => {
          handlePicked("video", e.target.files);
          e.target.value = "";
        }}
      />
      <input
        ref={documentInputRef}
        type="file"
        accept={acceptOf("document")}
        multiple={composerTools}
        className="hidden"
        onChange={(e) => {
          handlePicked("document", e.target.files);
          e.target.value = "";
        }}
      />

      {attachItems.includes("audio") && (
        <input
          ref={audioInputRef}
          type="file"
          accept={MESSENGER_ACCEPT.audio}
          multiple={composerTools}
          className="hidden"
          onChange={(e) => {
            handlePicked("audio", e.target.files);
            e.target.value = "";
          }}
        />
      )}

      {extrasOn && (
        <input
          ref={stickerInputRef}
          type="file"
          accept={PICKER_ACCEPT.image}
          className="hidden"
          data-sticker-input
          onChange={(e) => {
            addFiles(Array.from(e.target.files ?? []), "sticker");
            e.target.value = "";
          }}
        />
      )}

      {composerTools && !noteMode && (
        <ComposerDrafts
          drafts={drafts}
          adding={adding}
          allowCaption={!isInstagram && !isMessenger}
          onCaptionChange={setCaption}
          onRemove={(id, byKeyboard) => {
            discardDraft(id);
            if (byKeyboard) textareaRef.current?.focus();
          }}
          onSend={() => void handleSend()}
          onCancelAdding={cancelAdding}
        />
      )}
      {composerTools && !recording && (
        <div aria-live="polite">
          {link.preview && (
            <LinkPreviewCard
              preview={link.preview}
              onRemove={() => {
                link.remove();
                textareaRef.current?.focus();
              }}
            />
          )}
        </div>
      )}

      {draft ? (
        <MediaDraftPreview
          draft={draft}
          busy={busy}
          readOnly={readOnly}
          onCaptionChange={(caption) => setCaption(draft.id, caption)}
          allowCaption={!isInstagram && !isMessenger}
          onDiscard={() => discardDraft(draft.id)}
          onSend={sendDraft}
          sendDisabled={isMessenger && windowClosed}
          t={t}
        />
      ) : recording ? (
        // Recording bar — replaces the composer while the mic is live.
        <div className="flex items-center gap-3 rounded-[18px] border border-border bg-muted px-4 py-2.5">
          <span className="flex h-2.5 w-2.5 shrink-0 animate-pulse rounded-full bg-red-500" />
          <span className="flex-1 text-sm text-foreground">
            {t("recording", { current: formatDuration(recordSeconds), max: formatDuration(MAX_RECORDING_SECONDS) })}
          </span>
          <button
            type="button"
            onClick={cancelRecording}
            className="rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-card hover:text-foreground"
          >
            {t("cancel")}
          </button>
          <Button
            size="sm"
            onClick={stopRecording}
            className="size-8 pointer-coarse:size-11 shrink-0 rounded-full bg-primary p-0 hover:bg-primary/90"
            title={t("stopAndAttach")}
          >
            <Square className="h-4 w-4" />
          </Button>
        </div>
      ) : (
        // One rounded box: the text on top, one row of tools and the round send button below.
        <div
          data-composer-mode={noteMode ? "note" : "reply"}
          className={cn(
            "studio-composer-box relative flex flex-col rounded-[18px] border border-border px-2.5 pt-1 pb-1.5",
            noteMode ? "studio-note" : "bg-card",
          )}
        >
          {dragging && takesFiles && (
            <div className="border-primary bg-background/90 text-foreground pointer-events-none absolute inset-0 z-10 grid place-items-center rounded-[18px] border-2 border-dashed text-sm font-medium" data-composer-drop>
              {t("dropFiles")}
            </div>
          )}
          {slash !== null && (
            <SlashQuickReplies
              id={`slash-${conversationId}`}
              items={quickReplyList}
              query={slash}
              activeIndex={Math.min(slashIndex, Math.max(0, slashMatches.length - 1))}
              onPick={(qr) => pickSlashRef.current(qr)}
              onHover={setSlashIndex}
              composerTools={composerTools}
            />
          )}
          {nameLine && (
            <p id={`sent-name-${conversationId}`} data-composer-name className="truncate px-0.5 pt-1 text-[11px] text-muted-foreground">
              {t.rich("nameShown", { name: sentName, bdi: () => <Bdi>{sentName}</Bdi> })}
            </p>
          )}
          {replyOff ? (
            <p data-composer-read-only className="px-0.5 py-1.5 text-sm leading-5 text-muted-foreground">{tm(messengerReply === "off" ? "readOnly" : `failure.${messengerReply}`)}</p>
          ) : (
          <textarea
            aria-label={noteMode ? t("noteLabel") : t("messageLabel")}
            aria-describedby={nameLine ? `sent-name-${conversationId}` : undefined}
            aria-autocomplete={noteMode ? undefined : "list"}
            aria-controls={slash !== null ? `slash-${conversationId}` : undefined}
            aria-activedescendant={slash !== null && slashMatches.length > 0 ? `slash-${conversationId}-${Math.min(slashIndex, slashMatches.length - 1)}` : undefined}
            ref={textareaRef}
            value={text}
            onChange={handleChange}
            onKeyDown={handleKeyDown}
            placeholder={
              readOnly
                ? t("readOnlyPlaceholder")
                : noteMode
                  ? t("notePlaceholder")
                  : windowClosed && !(isMessenger && messengerReply === "loading")
                  ? isMessenger
                    ? tm("windowClosedShort")
                    : isInstagram
                    ? tc("windowClosed")
                    : t("sessionExpiredPlaceholder")
                  : t("typeMessagePlaceholder")
            }
            disabled={(windowClosed && !noteMode) || readOnly}
            rows={1}
            // Textarea keeps its own inline title — the GatedButton
            // wrapping pattern doesn't apply to non-button inputs.
            // The placeholder text also surfaces the read-only state.
            title={readOnly ? t("readOnlyTitle") : undefined}
            className={cn(
              "customer-text block max-h-[136px] min-h-9 w-full min-w-0 resize-none overflow-y-auto border-0 bg-transparent px-0.5 py-1.5 text-sm leading-5 text-foreground placeholder-muted-foreground outline-none placeholder:truncate",
              ((windowClosed && !noteMode) || readOnly) && "cursor-not-allowed opacity-50"
            )}
          />
          )}
          {/* One row under the text: Reply / Note, the tools (scrolling sideways if a phone runs out of room), hints, Send. */}
          <div className="mt-0.5 flex min-w-0 items-center gap-1" data-support-area="inbox.composer.toolbar">
          {onAddNote && (
            <SegmentedControl
              size="sm"
              aria-label={t("composeMode")}
              value={mode}
              onValueChange={(value) => {
                setMode(value);
                requestAnimationFrame(() => textareaRef.current?.focus());
              }}
              options={[
                { value: "reply", label: <><Reply className="size-3.5 rtl:-scale-x-100" aria-hidden /><span className="sr-only @2xl:not-sr-only">{t("tabReply")}</span></> },
                { value: "note", label: <><StickyNote className="size-3.5" aria-hidden /><span className="sr-only @2xl:not-sr-only">{t("tabNote")}</span></> },
              ]}
              className="shrink-0"
            />
          )}
          {!replyOff && (
          <div className="flex min-w-0 items-center gap-0.5 overflow-x-auto [scrollbar-width:none]">
          {/* With the reply window closed, emoji, attach and quick replies cannot be used; a narrow thread drops them so + stays in view. The narrowest phones leave emoji to their keyboard. */}
          <div className={windowClosed && !noteMode ? "hidden @2xl:contents" : "hidden @min-[22rem]:contents"}>
            <EmojiPicker onPick={insertAtCaret} disabled={readOnly || (windowClosed && !noteMode)} />
            <DictateButton key={`${conversationId}:${mode}`} enabled={rewrite.dictation} disabled={windowClosed && !noteMode}
              onText={(phrase) => { setText((prev) => appendPhrase(prev, phrase)); requestAnimationFrame(adjustHeight); }} />
          </div>
          {!noteMode && (
          <>
          {/* Attach menu — photo / video / document / voice, each with its own coloured tile. */}
          <DropdownMenu>
            <DropdownMenuTrigger
              disabled={inputsDisabled || busy}
              aria-label={t("attachMedia")}
              title={readOnly ? t("readOnlyTitle") : t("attachMedia")}
              className={cn("inline-flex size-8 pointer-coarse:size-11 shrink-0 items-center justify-center rounded-lg p-0 text-muted-foreground transition-colors duration-150 hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50", windowClosed && "hidden @2xl:inline-flex")}
            >
              {busy ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Paperclip className="h-4 w-4" />
              )}
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" side="top" sideOffset={8} className="w-52 [&_[role=menuitem]]:min-h-10">
              <DropdownMenuItem onClick={() => imageInputRef.current?.click()}>
                <PanelIcon icon={ImageIcon} tone="blue" className="size-7 rounded-lg [&>svg]:size-4" />
                {t("photo")}
              </DropdownMenuItem>
              {attachItems.includes("video") && (
                <DropdownMenuItem onClick={() => videoInputRef.current?.click()}>
                  <PanelIcon icon={Video} tone="pink" className="size-7 rounded-lg [&>svg]:size-4" />
                  {t("video")}
                </DropdownMenuItem>
              )}
              {attachItems.includes("audio") && (
                <DropdownMenuItem onClick={() => audioInputRef.current?.click()}>
                  <PanelIcon icon={AudioLines} tone="orange" className="size-7 rounded-lg [&>svg]:size-4" />
                  {tm("audio")}
                </DropdownMenuItem>
              )}
              <DropdownMenuItem onClick={() => documentInputRef.current?.click()}>
                <PanelIcon icon={FileText} tone="violet" className="size-7 rounded-lg [&>svg]:size-4" />
                {t("document")}
              </DropdownMenuItem>
              {attachItems.includes("voiceNote") && (
                <DropdownMenuItem onClick={() => void startRecording()}>
                  <PanelIcon icon={Mic} tone="orange" className="size-7 rounded-lg [&>svg]:size-4" />
                  {t("voiceNote")}
                </DropdownMenuItem>
              )}
              {attachItems.includes("mediaLibrary") && (
                <DropdownMenuItem onClick={() => setMediaLibraryOpen(true)}>
                  <PanelIcon icon={Images} tone="green" className="size-7 rounded-lg [&>svg]:size-4" />
                  {t("mediaLibrary")}
                </DropdownMenuItem>
              )}
              {/* Location: WhatsApp only (Instagram's Send API has no location message). */}
              {isWhatsApp && onSendLocation && (
                <DropdownMenuItem onClick={() => setLocationOpen(true)}>
                  <PanelIcon icon={MapPin} tone="amber" className="size-7 rounded-lg [&>svg]:size-4" />
                  {t("location")}
                </DropdownMenuItem>
              )}
              {extrasOn && (
                <DropdownMenuItem onClick={() => setContactsOpen(true)}>
                  <PanelIcon icon={ContactRound} tone="blue" className="size-7 rounded-lg [&>svg]:size-4" />
                  {tExtras("contactCard")}
                </DropdownMenuItem>
              )}
              {extrasOn && (
                <DropdownMenuItem onClick={() => stickerInputRef.current?.click()}>
                  <PanelIcon icon={Sticker} tone="pink" className="size-7 rounded-lg [&>svg]:size-4" />
                  {tExtras("sticker")}
                </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>

          {/* + menu — interactive messages, quick replies and the other sends are
              gated on the 24h window like free-form text; New order / quote / deal are not.
              Templates, AI, Translate, Remind and Schedule live here too, so the tool row
              shows only emoji, attach and quick replies. */}
          <DropdownMenu>
            <DropdownMenuTrigger
              disabled={readOnly}
              data-composer-more
              aria-label={t("moreActions")}
              title={readOnly ? t("readOnlyTitle") : t("moreActions")}
              className="inline-flex size-8 pointer-coarse:size-11 shrink-0 items-center justify-center rounded-lg p-0 text-muted-foreground transition-colors duration-150 hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Plus className="h-4 w-4" />
            </DropdownMenuTrigger>
            {/* Grouped by what the agent wants to do; each action has its own coloured tile. */}
            <DropdownMenuContent align="start" className={cn("w-64 border-border bg-popover p-1.5 slim-scroll [&_[role=menuitem]]:min-h-8 [&_[role=menuitem]]:gap-2.5 [&_[role=menuitem]]:font-medium [&_[role=separator]]:my-1",
              // Website chat and Messenger: from 768px only the Create tiles are left, so no divider above them.
              plainTools && !assistInMenu && "md:[&_[role=separator]]:hidden")}>
              {/* Website chat and Messenger: quick replies is the only Send item, and it shows on phones only. */}
              <DropdownMenuGroup className={plainTools ? "md:hidden" : undefined}>
              <DropdownMenuLabel className="px-2 pt-1 pb-0.5 text-xs font-semibold">{t("menuSend")}</DropdownMenuLabel>
              {isWhatsApp && (
                <DropdownMenuItem disabled={windowClosed} onClick={() => openInteractiveBuilder()}>
                  <PanelIcon icon={MessageSquareDashed} tone="blue" className="size-6 rounded-md" />
                  {t("interactiveMessage")}
                </DropdownMenuItem>
              )}
              {/* Phones: the quick replies button shows from 768px. */}
              <DropdownMenuItem className="md:hidden" disabled={windowClosed} onClick={() => setQuickReplyOpen(true)}>
                <PanelIcon icon={Zap} tone="amber" className="size-6 rounded-md" />
                {t("quickReplies")}
              </DropdownMenuItem>
              {isWhatsApp && isOpen("/forms") && (
                <DropdownMenuItem disabled={windowClosed} onClick={() => setSendFormOpen(true)}>
                  <PanelIcon icon={ClipboardList} tone="violet" className="size-6 rounded-md" />
                  {t("sendForm")}
                </DropdownMenuItem>
              )}
              {!plainTools && (!limited || canPay) && (
              <DropdownMenuItem disabled={windowClosed} onClick={() => setPaymentLinkOpen(true)}>
                <PanelIcon icon={CreditCard} tone="green" className="size-6 rounded-md" />
                {t("sendPaymentLink")}
              </DropdownMenuItem>
              )}
              {isWhatsApp && isOpen("/commerce/products") && (
                <DropdownMenuItem disabled={windowClosed} onClick={() => setSendProductOpen(true)}>
                  <PanelIcon icon={ShoppingBag} tone="pink" className="size-6 rounded-md" />
                  {t("sendProducts")}
                </DropdownMenuItem>
              )}
              {canSend && mayCheckout && !plainTools && isOpen("/commerce/store") && (
                <DropdownMenuItem disabled={windowClosed} onClick={() => setStorefrontLinkOpen(true)}>
                  <PanelIcon icon={Store} tone="orange" className="size-6 rounded-md" />
                  {t("sendStorefrontLink")}
                </DropdownMenuItem>
              )}
              {isWhatsApp && onSendLocation && (
                <DropdownMenuItem disabled={windowClosed} onClick={() => setLocationOpen(true)}>
                  <PanelIcon icon={MapPin} tone="amber" className="size-6 rounded-md" />
                  {t("location")}
                </DropdownMenuItem>
              )}
              </DropdownMenuGroup>
              {!readOnly && (!plainTools || assistInMenu) && <DropdownMenuSeparator />}
              {!readOnly && (!plainTools || assistInMenu) && (
              <DropdownMenuGroup>
              <DropdownMenuLabel className="px-2 pt-1 pb-0.5 text-xs font-semibold">{t("menuCompose")}</DropdownMenuLabel>
              {/* WhatsApp: Meta-approved templates; Instagram: saved card and button messages. */}
              {!readOnly && !plainTools && (
                <DropdownMenuItem disabled={isInstagram && windowClosed} onClick={onOpenTemplates} data-composer-templates>
                  <PanelIcon icon={LayoutTemplate} tone="blue" className="size-6 rounded-md" />
                  {t("sendTemplate")}
                </DropdownMenuItem>
              )}
              {!readOnly && !plainTools && mayAssist && (
                <DropdownMenuItem
                  disabled={drafting || windowClosed}
                  onClick={() => void (assistSuggest ? handleSuggest() : handleDraft())}
                >
                  {drafting ? <span className="flex size-6 items-center justify-center"><Loader2 className="size-3.5 animate-spin" /></span> : <PanelIcon icon={AiSparkles} tone="ai" className="size-6 rounded-md" />}
                  {assistSuggest ? tAssist("suggestReplies") : t("draftWithAI")}
                </DropdownMenuItem>
              )}
              {!readOnly && translate.available && (
                <DropdownMenuSub>
                  <DropdownMenuSubTrigger disabled={translate.busy}>
                    {translate.busy ? <span className="flex size-6 items-center justify-center"><Loader2 className="size-3.5 animate-spin" /></span> : <PanelIcon icon={Languages} tone="blue" className="size-6 rounded-md" />}
                    {tTranslate("button")}
                  </DropdownMenuSubTrigger>
                  <DropdownMenuSubContent className="border-border bg-popover">
                    <DropdownMenuItem onClick={() => void translate.translateIncoming()}>{tTranslate("incoming")}</DropdownMenuItem>
                    <DropdownMenuItem
                      disabled={!text.trim()}
                      onClick={async () => {
                        const translated = await translate.translateDraft(text);
                        if (!translated) return;
                        setText(translated);
                        requestAnimationFrame(() => { adjustHeight(); textareaRef.current?.focus(); });
                      }}
                    >
                      {tTranslate("outgoing")}
                    </DropdownMenuItem>
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
              )}
              {!readOnly && <RewriteMenuItems state={rewrite} draft={text} />}
              </DropdownMenuGroup>
              )}
              {/* Website chat and Messenger have no scheduled replies, and the thread's own banner keeps the reminders. */}
              {!(plainTools && remindersInBanner) && (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuGroup>
                    <DropdownMenuLabel className="px-2 pt-1 pb-0.5 text-xs font-semibold">{t("menuFollowUp")}</DropdownMenuLabel>
                    {followUps.menuItems}
                  </DropdownMenuGroup>
                </>
              )}
              {canSend && contact && <ComposerRecordItems onOpen={setRecordOpen} />}
            </DropdownMenuContent>
          </DropdownMenu>

          {/* From 768px; phones reach it through the + menu. */}
          <div className={cn("hidden shrink-0 items-center gap-0.5", windowClosed ? "@2xl:flex" : "md:flex")}>
            <button
              type="button"
              disabled={readOnly || windowClosed}
              onClick={() => setQuickReplyOpen(true)}
              title={t("quickRepliesHint")}
              aria-label={t("quickReplies")}
              data-composer-quick-replies
              className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg p-0 text-muted-foreground transition-colors duration-150 hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Zap className="h-4 w-4" />
            </button>
          </div>
          {toolbarExtra}
          </>
          )}
          </div>
          )}
          <span className="flex-1" />
          {/* Shown while the agent is typing, where there is room. */}
          {!replyOff && <span className="hidden shrink-0 truncate text-[10px] text-muted-foreground @3xl:group-focus-within/composer:inline">
            {t("newLineHint")}
          </span>}
          {isInstagram && text && !noteMode && (
            <span
              data-instagram-bytes
              className={cn("shrink-0 text-[10px] tabular-nums text-muted-foreground", overInstagramLimit && "text-red-600 dark:text-red-400")}
            >
              {tc("byteCounter", { used: textBytes, max: INSTAGRAM_LIMITS.textBytes })}
            </span>
          )}
          {!isInstagram && !replyOff && textChars > 0 && !noteMode && (
            <span
              data-whatsapp-chars
              className={cn("hidden shrink-0 text-[10px] tabular-nums text-muted-foreground @xl:inline", overWhatsAppLimit && "inline text-red-600 dark:text-red-400")}
            >
              {t("charCounter", { used: textChars, max: textMax })}
            </span>
          )}
          {/* Messenger (v2.3-g): the AI's state and take over only; it has no drafts. */}
          {isWebchat ? null : typeof aiControl === "function"
            ? aiControl({
                suggestReply: mayAssist && !isMessenger && !readOnly && !windowClosed && !noteMode ? () => void (assistSuggest ? handleSuggest() : handleDraft()) : undefined,
                translateIncoming: !readOnly && translate.available ? () => void translate.translateIncoming() : undefined,
                busy: drafting || translate.busy || rewrite.busy,
              })
            : aiControl}
          {/* The reply window's time left shows in the thread header. */}
          {replyOff ? null : !noteMode && windowClosed && isWhatsApp ? (
            <GatedButton
              size="sm"
              canAct={!readOnly}
              gateReason={tGate("reasons.sendMessages")}
              onClick={onOpenTemplates}
              data-composer-use-template
              className="h-8 shrink-0 gap-1 rounded-full bg-primary px-3 text-xs hover:bg-primary/90"
            >
              <LayoutTemplate className="hidden h-3.5 w-3.5 @min-[25rem]:block" />
              {t("useTemplate")}
            </GatedButton>
          ) : (
            <GatedButton
              size="sm"
              canAct={!readOnly}
              gateReason={tGate("reasons.sendMessages")}
              disabled={(!text.trim() && (noteMode || !composerTools || !drafts.length)) || sending || (noteMode ? false : windowClosed || overInstagramLimit || overWhatsAppLimit || (composerTools && busy))}
              onClick={handleSend}
              aria-label={noteMode ? t("addNote") : t("send")}
              title={noteMode ? t("addNote") : t("send")}
              className="size-8 pointer-coarse:size-11 shrink-0 rounded-full bg-primary p-0 hover:bg-primary/90 disabled:opacity-30"
            >
              <Send className="h-4 w-4 rtl:-scale-x-100" />
            </GatedButton>
          )}
          </div>
        </div>
      )}


      {/* Interactive-message builder dialog. */}
      <Dialog open={interactiveOpen} onOpenChange={setInteractiveOpen}>
        <DialogContent className="gap-3 sm:max-w-3xl" data-support-area="inbox.composer.interactive-message">
          <DialogHeader className="flex-row items-center gap-3 pe-8">
            <span className="bg-violet-500/12 grid size-9 shrink-0 place-items-center rounded-xl text-violet-600 dark:text-violet-400" aria-hidden>
              <Zap className="size-[18px]" />
            </span>
            <DialogTitle className="text-[15px] font-semibold">{t("interactiveMessage")}</DialogTitle>
          </DialogHeader>
          {/* Beside the form the window grows until the whole phone shows. */}
          <div className="-mx-1 max-h-[64vh] sm:max-h-[calc(100dvh-190px)] overflow-y-auto overscroll-contain px-1">
            <InteractiveBuilder
              value={interactivePayload}
              onChange={setInteractivePayload}
              phone={{ title: account?.name || tInteractive("phoneBusiness"), subtitle: tInteractive("phoneSubtitle") }}
            />
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              className="rounded-full"
              disabled={savingQuickReply}
              onClick={saveAsQuickReply}
            >
              {savingQuickReply ? (
                <Loader2 className="me-1 h-4 w-4 animate-spin" />
              ) : (
                <Zap className="me-1 h-4 w-4" />
              )}
              {t("saveAsQuickReply")}
            </Button>
            <Button className="rounded-full" onClick={sendInteractive}>
              <Send className="me-1 h-4 w-4 rtl:-scale-x-100" />
              {t("send")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {onSendLocation && isWhatsApp && (
        <LocationDialog
          accountId={accountId}
          open={locationOpen}
          onOpenChange={setLocationOpen}
          onSend={(location) => {
            onSendLocation(location, replyTo?.id);
            onClearReply?.();
          }}
        />
      )}
      {onSendContacts && (
        <ContactCardDialog
          open={contactsOpen}
          onOpenChange={setContactsOpen}
          onSend={(payload) => {
            onSendContacts(payload, replyTo?.id);
            onClearReply?.();
          }}
        />
      )}
      <SendFormDialog open={sendFormOpen} onOpenChange={setSendFormOpen} conversationId={conversationId} />
      <SendPaymentLinkDialog open={paymentLinkOpen} onOpenChange={setPaymentLinkOpen} conversationId={conversationId} />
      <SendStorefrontLinkDialog open={storefrontLinkOpen} onOpenChange={setStorefrontLinkOpen} conversationId={conversationId} />
      <SendProductDialog open={sendProductOpen} onOpenChange={setSendProductOpen} conversationId={conversationId} />
      {canSend && contact && <ComposerRecordDialogs open={recordOpen} contact={contact} conversationId={conversationId} onClose={() => setRecordOpen(null)} />}

      <MediaPicker
        open={mediaLibraryOpen}
        onOpenChange={setMediaLibraryOpen}
        onPick={handlePickLibraryMedia}
      />

      {/* Quick-reply picker. */}
      <QuickReplyPicker
        open={quickReplyOpen}
        onOpenChange={setQuickReplyOpen}
        onPick={handlePickQuickReply}
        composerTools={composerTools}
      />
    </div>
  );
}

/**
 * Staged-attachment preview with caption + send/discard. Declared at
 * module scope (not nested in MessageComposer) so React keeps it mounted
 * across the parent's re-renders — a nested component would remount the
 * caption input on every keystroke and drop focus.
 */
function MediaDraftPreview({
  draft,
  busy,
  readOnly,
  onCaptionChange,
  allowCaption = true,
  onDiscard,
  onSend,
  sendDisabled = false,
  t,
}: {
  draft: MediaDraft;
  busy: boolean;
  readOnly: boolean;
  onCaptionChange: (caption: string) => void;
  /** Instagram has no media captions. */
  allowCaption?: boolean;
  onDiscard: () => void;
  onSend: () => void;
  /** Messenger: the time to reply is over, or the chat is read-only. */
  sendDisabled?: boolean;
  t: ReturnType<typeof useTranslations>;
}) {
  const tGate = useTranslations("GatedButton");
  return (
    <div className="rounded-xl border border-border bg-muted/40 p-3">
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          {draft.kind === "image" && (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={draft.mediaUrl}
              alt={draft.filename}
              className="max-h-40 rounded-lg object-cover"
            />
          )}
          {draft.kind === "video" && (
            <video src={draft.mediaUrl} controls className="max-h-40 rounded-lg" />
          )}
          {draft.kind === "audio" && (
            <audio src={draft.mediaUrl} controls className="w-full" />
          )}
          {draft.kind === "document" && (
            <div className="flex items-center gap-2 text-sm text-foreground">
              <FileText className="h-5 w-5 shrink-0 text-muted-foreground" />
              <span className="truncate">{draft.filename}</span>
            </div>
          )}
        </div>
        <button
          type="button"
          onClick={onDiscard}
          aria-label={t("removeAttachment")}
          className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="mt-2 flex items-end gap-2">
        {allowCaption && draft.kind !== "audio" && !draft.sticker && (
          <input
            value={draft.caption}
            maxLength={MEDIA_CAPTION_MAX}
            onChange={(e) => onCaptionChange(e.target.value)}
            onKeyDown={(e) => {
              if (shouldSendOnEnter(e.nativeEvent, window.matchMedia('(pointer: coarse)').matches)) {
                e.preventDefault();
                onSend();
              }
            }}
            placeholder={t("addCaption")}
            className="flex-1 rounded-xl border border-border bg-muted px-4 py-2.5 text-sm text-foreground placeholder-muted-foreground outline-none transition-colors focus:border-primary/50"
          />
        )}
        <GatedButton
          size="sm"
          canAct={!readOnly}
          gateReason={tGate("reasons.sendMessages")}
          disabled={busy || sendDisabled}
          onClick={onSend}
          className={cn(
            "h-9 w-9 shrink-0 bg-primary p-0 hover:bg-primary/90 disabled:opacity-40",
            (draft.kind === "audio" || draft.sticker || !allowCaption) && "ms-auto",
          )}
        >
          <Send className="h-4 w-4 rtl:-scale-x-100" />
        </GatedButton>
      </div>
    </div>
  );
}
