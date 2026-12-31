'use client';
import { AiSummaryDock } from '@/components/inbox/ai-assist/ai-summary-panel';
import {
  historyAfterNewestPage,
  isNearBottom,
  loadMessagePage,
  MESSAGE_PAGE_SIZE,
  type ThreadHistory,
} from '@/lib/inbox/message-history';
import {
  isTempMessage,
  newTempMessageId,
  confirmedSendUpdate,
} from '@/lib/inbox/optimistic-messages';
import { useMessengerPages } from '@/components/messenger/use-messenger-pages';
import { messengerReply } from '@/lib/messenger/composer';
import { hasNewerCopy, messageFailureReason, messengerSendFailure, sendFailureFields } from '@/lib/inbox/message-failure';
import {
  matchMessageTemplate,
  templateNamesInMessages,
} from '@/lib/whatsapp/template-message-view';
import { authFetch } from '@/lib/auth/client';
import { PLAIN_CLOSING, type ChatClosing, type CloseResult } from './close-reason-dialog';
import { closeConversation, saveConversation } from './resolve-api';

import { useState, useEffect, useCallback, useImperativeHandle, useRef, useMemo } from 'react';
import { createClient } from '@/lib/data/client';
import { useAuth } from '@/hooks/use-auth';
import { useAreaAccess } from '@/hooks/use-area';
import { useCan } from '@/hooks/use-can';
import { usePresence } from '@/hooks/use-presence';
import { PresenceDot } from '@/components/presence/presence-dot';
import { presenceLabel } from '@/lib/presence';
import { cn } from '@/lib/utils';
import { Bdi } from '@/components/ui/bdi';
import { safeName } from '@/lib/ui/bidi';
import { conversationChannel } from '@/components/inbox/channel-badge';
import { loadChatExports, saveResponse } from './chat-export-api';
import { ReminderBanner, ReminderDialog } from './follow-up-bar';
import { InlineNote, useThreadNotes } from './notes/inline-notes';
import { NotesOnlyBar, useNotesOnly } from './notes-only';
import { handlingSentence } from './handling-history';
import type { HandlingEvent } from '@/lib/inbox/handling-history';
import type { CallListItem } from '@/lib/calls/call-list';
import { callingPublicEnabled } from '@/lib/whatsapp/calling/flag';
import type { PermissionEventView } from '@/lib/whatsapp/calling/permissions';
import { CallButton } from '@/components/calls/call-button';
import { CallPermissionLine } from '@/components/calls/call-permission-line';
import { useCallPermission } from '@/components/calls/use-call-permission';
import { CallLine } from '@/components/calls/call-history/call-line';
import type { InboxFolders } from './use-inbox-folders';
import { LabelDot } from './label-picker';
import { PanelIcon } from './panel-icon';
import type { ConversationNoteView } from './notes/notes-panel';
import type { SendLocationPayload } from './location-dialog';
import type { SendContactsPayload } from './contact-card-dialog';
import { INSTAGRAM_REACTION } from '@/lib/instagram/reaction-emoji';
import { pauseActive, phoneAppPause } from '@/lib/inbox/pause-state';
import dynamic from 'next/dynamic';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { InlineError } from '@/components/ui/inline-error';
import { OptedOutBanner } from './consent';
import { ChannelGlyph } from './channel-glyph';
import { avatarTone, initials } from '@/lib/ui/avatar-tone';
import type {
  Conversation,
  ConversationChannel,
  Message,
  MessageReaction,
  Contact,
  ConversationStatus,
  MessageTemplate,
  Profile,
  InteractiveMessagePayload,
} from '@/types';
import {
  MessageSquare,
  ChevronDown,
  Check,
  ChevronLeft,
  PanelRight,
  Bell,
  BellOff,
  StickyNote,
  RotateCcw,
  MoreHorizontal,
  Mail,
  Download,
  UserRound,
  Ban,
  PauseCircle,
  PlayCircle,
  SquarePen,
  Tag as TagIcon,
  EyeOff,
  Eye,
  Star,
  Clock,
  Hand,
  UserMinus,
  Settings2,
  Search,
  FolderOpen,
  Link2,
  Loader2,
} from 'lucide-react';
import { NotesPanel } from './notes/notes-panel';
import {
  MESSAGE_ID_ATTRIBUTE,
  messageElementSelector,
  useJumpToMessage,
} from './search/use-jump-to-message';
import { getSessionWindow, latestCustomerMessageAt } from '@/lib/inbox/session';
import { shortTimeLeft } from './session-rail';
import { instagramWindowBanner } from '@/lib/instagram/window';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

/** The reply window's time left: the inbox's shared rounding (down), with days for Instagram's 7-day window. */
function windowTimeLeft(ms: number): string {
  if (ms >= 48 * 60 * 60_000) return `${Math.floor(ms / (24 * 60 * 60_000))}d`;
  return shortTimeLeft(ms);
}
import { useSessionClock } from '@/hooks/use-session-clock';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { useWorkspaceChannels } from '@/hooks/use-workspace-channels';
import { useCustomerName } from '@/hooks/use-customer-name';
import { useOpenCounts } from '@/components/inbox/use-open-counts';
import { ChatTasksChip } from '@/components/tasks/chat-tasks-chip';
import { TaskDialog } from '@/components/tasks/task-dialog';
import { TicketDialog } from '@/components/customer-tickets/ticket-dialog';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { ChatDeleteDialog, ChatDeleteItems } from './chat-delete';
import type { ChatDeleteAction } from '@/lib/inbox/chat-delete';
import { HiddenMessageRow } from './hidden-message-row';
import { isHiddenMessage } from '@/lib/inbox/hidden-message';
import { addDays } from '@/lib/analytics/range';
import { formatDate } from '@/lib/format/date';
import { dayInZone } from '@/lib/time/workspace-time';
import { useLocale, useTranslations } from 'next-intl';
import { useFormatter } from '@/lib/format/use-formatter';
import { PAUSE_MINUTES_CHOICES } from '@/lib/flows/types';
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
} from '@/components/ui/dropdown-menu';
import { VoiceTranscriptsProvider } from './transcripts/context';
import { useThreadTranscripts } from './transcripts/use-thread-transcripts';
import { TranslateChatItem } from './translations/translate-chat-item';
import { TranslationsProvider, useThreadTranslations } from './translations/use-thread-translations';
import { MessageBubble, messageRetryFromLog, type MessageRetry } from './message-bubble';
import { MessageActions } from './message-actions';
import { WhatsAppFormatting } from './chat-tools/formatted-text';
import { ChatSearchBar } from './chat-tools/chat-search-bar';
import { StarredPanel } from './chat-tools/starred-panel';
import { FilesPanel } from './chat-tools/files-panel';
import { useChatStars } from './chat-tools/use-chat-stars';
import { chatLink, JUMP_MAX_PAGES } from './chat-tools/chat-tools-api';
import { forwardRefusal, MAX_FORWARD_MESSAGES } from '@/lib/inbox/forward';
import { extrasRefusalOf } from '@/lib/inbox/whatsapp-extras';
import { contactCardsText } from '@/lib/whatsapp/contact-cards';
import { MediaLightbox } from './media-lightbox';
import { collectMediaGallery } from '@/lib/media/gallery';
import {
  MessageComposer,
  CHAT_MEDIA_BUCKET,
  type ComposerActions,
  type SendMediaPayload,
  type TypedText,
} from './message-composer';
import { deleteAccountMedia } from '@/lib/storage/upload-media';
import { TemplatePicker, type TemplateSendValues } from './template-picker';
import { reportTemplateUsed } from './template-state';
import { InstagramTemplatePicker, type InstagramTemplate } from './instagram-template-picker';
import { AiThreadBanner } from './ai-thread-banner';
import type { InboxFeatures } from './inbox-list-api';
import { SpamBanner } from './spam/spam-banner';
import { ThreadSpamItems } from './spam/thread-spam-items';
import { useThreadSpam } from './spam/use-thread-spam';
import { HeaderLeadChip } from './ai-assessment/header-lead-chip';
import { useAssistAvailability } from './ai-assist/use-ai-assist';
import { buildReplyPreview } from './reply-quote';
import { renderTemplateBody } from '@/lib/whatsapp/template-body';
import { fetchSentTemplates } from '@/lib/whatsapp/sent-templates-client';
import { contactHandle } from '@/lib/whatsapp/wa-identity';
import { toast } from 'sonner';
import { broadcastOrigin } from '@/lib/broadcasts/message-origin';
import { CollisionBanner } from '@/components/inbox/collision-notice';
import type { PresenceOther } from '@/lib/inbox/conversation-presence-shared';

const ChatExportDialog = dynamic(() => import('./chat-export-dialog').then((m) => m.ChatExportDialog));

interface ReplyDraft {
  id: string;
  authorLabel: string;
  preview: string;
}

interface MessageThreadProps {
  /** v1.1-f (INBOX_COLLISION_ENABLED): teammates on this chat. Absent while the switch is off. */
  collision?: { others: PresenceOther[]; onTyping: () => void; onStopTyping: () => void };
  conversation: Conversation | null;
  contact: Contact | null;
  messages: Message[];
  onMessagesLoaded: (
    messages: Message[],
    conversationId: string,
    older?: boolean
  ) => void;
  onNewMessage: (message: Message) => void;
  onUpdateMessage: (id: string, updates: Partial<Message>) => void;
  onStatusChange: (conversationId: string, status: ConversationStatus) => void;
  onAssignChange: (
    conversationId: string,
    assignedAgentId: string | null
  ) => void;
  /**
   * On mobile, the thread is shown full-screen with the conversation list
   * hidden. This callback lets the page deselect the active conversation
   * and reveal the list again. Rendered as a back-arrow in the header on
   * mobile only.
   */
  onBack?: () => void;
  /**
   * Increment to force the messages + reactions fetch effects to refire.
   * Parent bumps this on realtime reconnect / tab visibility → visible
   * so the open thread catches up on any events sent while the WS was
   * disconnected or the tab was throttled. Optional so existing callers
   * keep working.
   */
  resyncToken?: number;
  /**
   * Desktop-only contact-panel toggle. The page owns the open/closed
   * state (it's the one that renders the sidebar), so the thread just
   * reflects it and asks the page to flip it. Both optional so existing
   * callers keep working; the toggle button only renders when
   * `onToggleContactPanel` is wired up.
   */
  contactPanelOpen?: boolean;
  onToggleContactPanel?: () => void;
  /**
   * Scroll to and flash a message (from inbox search). A new `nonce` repeats
   * the jump for the same message. Older history pages load as needed.
   */
  jumpRequest?: { messageId: string; nonce: number } | null;
  /** Meta approved the Instagram Human Agent feature (from /api/instagram/status); banner only, the server re-checks. */
  instagramHumanAgent?: boolean;
  /** Marked unread from the More menu: the page updates its list and closes the chat (an open chat reads itself). */
  onMarkedUnread?: (conversationId: string) => void;
  /** A01: the member muted this chat, and the menu's own actions (mute; unread for me closes the chat, as above). */
  muted?: boolean;
  onOwnAction?: (action: 'mute' | 'unmute' | 'unread-for-me') => void;
  /** A01: opens the forward dialog, which outlives this chat; `onEnd` once something was tried and the dialog closed. */
  onForward?: (messages: Message[], onEnd: () => void) => void;
  /** A01: grows when a message of this chat was hidden or deleted, so an open Starred or Files panel reads again. */
  goneRevision?: number;
  /** A01 225: grows when this chat was cleared, so the search hits and the messages chosen for a forward end. */
  clearedRevision?: number;
  /** The contact changed here (blocked or unblocked). */
  onContactUpdated?: (contact: Contact) => void;
  /** Fields of the conversation changed here (automation paused or resumed). */
  onConversationPatch?: (conversationId: string, patch: Partial<Conversation>) => void;
  /** spam-a: the optional parts that are on (spam, Block on WhatsApp); null when none is. */
  features?: InboxFeatures | null;
  /** A04 (229): closes with a reason where the workspace asks for one. */
  closing?: ChatClosing;
  /** Opens the New message dialog from the empty thread. */
  onStartNew?: () => void;
  /** Stage 5 labels of the open conversation (the More menu's Label submenu; hidden without them). */
  folders?: InboxFolders;
  /** The thread took over `jumpRequest`. */
  onJump?: () => void;
  /** A03 (205): the typed text of the chats in tabs (message-composer.tsx). */
  typedTexts?: Map<string, TypedText>;
  /** A03 (205): the buttons the keyboard shortcuts press. */
  actionsRef?: React.Ref<ThreadActions>;
  /** v3.4-e: one more line among the banners at the top of the chat. */
  banner?: React.ReactNode;
}

/** The thread's own functions behind its buttons, for the inbox's keyboard shortcuts. */
export interface ThreadActions {
  /** Resolve or Reopen. Whatever the button asks first, the shortcut asks too. */
  toggleResolved: () => void;
  openAssign: () => void;
  writeReply: (text?: string) => void;
}

/** A tile's label in the chat menu: as wide as its longest word, so two words go on two lines and nothing is cut. */
const TILE_LABEL = 'mx-auto w-min max-w-full text-center leading-tight text-balance break-keep break-words';

/** "Today", "Yesterday" or the date, judged and written in the workspace time zone. */
export function formatDateSeparator(
  dateStr: string,
  t: (key: 'today' | 'yesterday') => string,
  timeZone: string,
  locale: string,
  now: Date = new Date()
): string {
  const day = dayInZone(new Date(dateStr), timeZone);
  const today = dayInZone(now, timeZone);
  if (day === today) return t('today');
  if (day === addDays(today, -1)) return t('yesterday');
  return formatDate(dateStr, { style: 'day', locale, timeZone });
}

/** A message, an internal note, a system event (assigned, resolved, reopened) or a WhatsApp call (v2.0-d) shown among the messages. */
export type TimelineItem =
  | { kind: 'message'; at: string; message: Message }
  | { kind: 'note'; at: string; note: ConversationNoteView }
  | { kind: 'event'; at: string; event: HandlingEvent }
  | { kind: 'call'; at: string; call: CallListItem }
  /** v2.0-c: the customer's reply about being called. */
  | { kind: 'call_permission'; at: string; event: PermissionEventView };

/**
 * Messages in their order with the notes, system events and calls merged in by time.
 * While older history is not loaded, notes, events and calls from before the oldest
 * loaded message wait with it (they would otherwise all pile up at the top).
 */
export function buildTimeline(
  messages: Message[],
  notes: ConversationNoteView[],
  hasOlder: boolean,
  events: readonly HandlingEvent[] = [],
  calls: readonly CallListItem[] = [],
  permissionEvents: readonly PermissionEventView[] = []
): TimelineItem[] {
  const firstAt = hasOlder && messages[0] ? Date.parse(messages[0].created_at) : Number.NEGATIVE_INFINITY;
  const pending: TimelineItem[] = [
    ...notes.map((note): TimelineItem => ({ kind: 'note', at: note.created_at, note })),
    ...events.map((event): TimelineItem => ({ kind: 'event', at: event.at, event })),
    ...calls.map((call): TimelineItem => ({ kind: 'call', at: call.started_at, call })),
    ...permissionEvents.map((event): TimelineItem => ({ kind: 'call_permission', at: event.at, event })),
  ]
    .filter((item) => Date.parse(item.at) >= firstAt)
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const items: TimelineItem[] = [];
  let next = 0;
  for (const message of messages) {
    const at = Date.parse(message.created_at);
    while (next < pending.length && Date.parse(pending[next].at) < at) {
      items.push(pending[next]);
      next += 1;
    }
    items.push({ kind: 'message', at: message.created_at, message });
  }
  for (; next < pending.length; next += 1) items.push(pending[next]);
  return items;
}

/**
 * Replies a teammate sent while the chat was assigned to someone else, for the
 * team's "stepped in" line. The assignee at each message comes from the
 * assignment history; only the first message of each run by the same teammate
 * is marked. Unknown history (no event before the message) marks nothing.
 */
export function steppedInMessages(
  messages: readonly Message[],
  events: readonly HandlingEvent[]
): Map<string, { ownerId: string; ownerName: string | null }> {
  const changes = events
    .filter((e) => e.kind === 'assigned' || e.kind === 'unassigned')
    .map((e) => ({ at: Date.parse(e.at), owner: e.kind === 'assigned' ? e.to : null }))
    .sort((a, b) => a.at - b.at);
  const marked = new Map<string, { ownerId: string; ownerName: string | null }>();
  let runKey: string | null = null;
  for (const message of messages) {
    if (message.sender_type !== 'agent' || !message.sender_id) continue;
    const at = Date.parse(message.created_at);
    let owner: (typeof changes)[number]['owner'] = null;
    for (const change of changes) {
      if (change.at > at) break;
      owner = change.owner;
    }
    if (!owner || owner.id === message.sender_id) {
      runKey = null;
      continue;
    }
    const key = `${message.sender_id}|${owner.id}`;
    if (key !== runKey) marked.set(message.id, { ownerId: owner.id, ownerName: owner.name });
    runKey = key;
  }
  return marked;
}

/** Remembered per browser: whether the thread hides its system event lines. */
const HIDE_SYSTEM_KEY = 'inbox.hideSystemEvents';

/** Timeline items grouped by their day in the workspace time zone. */
export function groupTimelineByDate(items: TimelineItem[], timeZone: string) {
  const groups: { date: string; items: TimelineItem[] }[] = [];
  let currentDate = '';

  for (const item of items) {
    const day = dayInZone(new Date(item.at), timeZone);
    if (day !== currentDate) {
      currentDate = day;
      groups.push({ date: item.at, items: [item] });
    } else {
      groups[groups.length - 1].items.push(item);
    }
  }

  return groups;
}

// The empty and selected thread share the same quiet workspace surface.
const THREAD_BG_CLASSES = 'studio-thread bg-card';

export function MessageThread({
  collision,
  conversation,
  contact,
  messages,
  onMessagesLoaded,
  onNewMessage,
  onUpdateMessage,
  onStatusChange,
  onAssignChange,
  onBack,
  resyncToken = 0,
  contactPanelOpen,
  onToggleContactPanel,
  jumpRequest = null,
  instagramHumanAgent = false,
  onMarkedUnread,
  muted = false,
  onOwnAction,
  onForward,
  goneRevision = 0,
  clearedRevision = 0,
  onContactUpdated,
  onConversationPatch,
  features,
  closing = PLAIN_CLOSING,
  onStartNew,
  folders,
  typedTexts,
  onJump,
  actionsRef,
  banner,
}: MessageThreadProps) {
  // v1.1-f: a stable prop for the composer, so its Send/typing callbacks are not rebuilt every render.
  const collisionOthers = collision?.others;
  const collisionOnTyping = collision?.onTyping;
  const collisionOnStopTyping = collision?.onStopTyping;
  const composerCollision = useMemo(
    () =>
      collisionOthers && collisionOnTyping && collisionOnStopTyping
        ? { typing: collisionOthers.filter((o) => o.typing), onTyping: collisionOnTyping, onStopTyping: collisionOnStopTyping }
        : undefined,
    [collisionOthers, collisionOnTyping, collisionOnStopTyping]
  );
  const router = useRouter();
  const tPause = useTranslations('Inbox.pause');
  const tResolve = useTranslations('InboxResolve');
  const t = useTranslations('Inbox.messageThread');
  const tFailure = useTranslations('FailureReasons.reasons');
  const { timeZone: workspaceZone } = useWorkspaceTime();
  const locale = useLocale();
  const tChannel = useTranslations('Inbox.channel');
  const tMessenger = useTranslations('Inbox.messenger');
  const tList = useTranslations('Inbox.conversationList');
  const tComposer = useTranslations('Inbox.composer');
  const tReminders = useTranslations('Inbox.reminders');
  const tSidebar = useTranslations('Inbox.sidebar');
  const tFavourites = useTranslations('Inbox.favourites');
  const [reminderOpen, setReminderOpen] = useState(false);
  // A04 (197): the message a new reminder is about, and whether this server sends reminders by email.
  const [remindMessage, setRemindMessage] = useState<string | null>(null);
  const [reminderEmail, setReminderEmail] = useState(false);
  const scheduleTools = features?.schedule_tools === true;
  const tSearch = useTranslations('InboxSearch');
  const [notesOpen, setNotesOpen] = useState(false);
  /** The chats whose status is being saved: another chat can be opened, and resolved, meanwhile. */
  const [resolvingIds, setResolvingIds] = useState<readonly string[]>([]);
  const sessionNow = useSessionClock();
  const tQuote = useTranslations('Inbox.replyQuote');
  const tRow = useTranslations('Inbox.rowMenu');

  const { user, canSendMessages, accountRole, access } = useAuth();
  // AI assistant features this member can use (suggested replies; summaries live in the contact panel).
  const assist = useAssistAvailability(canSendMessages);
  const [blockOpen, setBlockOpen] = useState(false);
  const spam = useThreadSpam(conversation, features, onConversationPatch);
  // v1.3-i: tasks on leads, and the message a new task is about.
  const { data: workspaceChannels, loading: channelsLoading } = useWorkspaceChannels();
  const messengerPages = useMessengerPages();
  // A03 (235): the name customers see above this member's texts; asked for in WhatsApp chats only.
  const customerName = useCustomerName(canSendMessages && !!conversation && conversationChannel(conversation) === 'whatsapp', conversation?.id);
  const reloadCustomerName = customerName.reload;
  const tApi = useTranslations('Api');
  const openCounts = useOpenCounts(workspaceChannels?.findTools === true && canSendMessages);
  const { isOpen } = useAreaAccess();
  const canCall = useCan('send-messages', 'calls');
  const canTask = useCan('send-messages', 'tasks');
  const tasksOn = workspaceChannels?.tasks === true && isOpen('/tasks');
  // v2.4-j: hide a message from the team (HIDE_MESSAGE_ENABLED); the message Hide asks about, and those shown here.
  const hideOn = workspaceChannels?.hideMessages === true;
  const tHidden = useTranslations('Inbox.hiddenMessage');
  // A01: the chat tools (INBOX_CHAT_TOOLS_ENABLED) and forwarding (INBOX_FORWARD_ENABLED). Off: nothing below shows or loads.
  const chatToolsOn = workspaceChannels?.chatTools === true;
  // A link can lead to one message: a copied one (A01), or the alert of a reminder about a message (A04).
  const linksOn = chatToolsOn || scheduleTools;
  const forwardOn = workspaceChannels?.forwardMessages === true && canSendMessages;
  const tTools = useTranslations('ChatTools');
  // A02: contact cards, stickers and "played" (INBOX_WHATSAPP_EXTRAS_ENABLED), WhatsApp only.
  const extrasOn = workspaceChannels?.whatsappExtras === true && (conversation?.channel ?? 'whatsapp') === 'whatsapp';
  const tExtras = useTranslations('Inbox.extras');
  const [searchOpen, setSearchOpen] = useState(false);
  const [toolPanel, setToolPanel] = useState<'starred' | 'files' | null>(null);
  /** The messages chosen for a forward; null while none are being chosen. */
  const [selected, setSelected] = useState<ReadonlySet<string> | null>(null);
  const moreRef = useRef<HTMLButtonElement>(null);
  const searchButtonRef = useRef<HTMLButtonElement>(null);
  const selectBarRef = useRef<HTMLDivElement>(null);
  // The More menu gives the focus back to its button, unless what it opened takes it.
  const menuOpensTool = useRef(false);
  const stars = useChatStars(chatToolsOn ? conversation?.id ?? null : null, resyncToken, goneRevision, () => toast.error(tTools('starFailed')));
  const reloadStars = stars.reload;
  const [hideFor, setHideFor] = useState<Message | null>(null);
  // A01 225: Clear messages or Delete chat (INBOX_CHAT_DELETE_ENABLED), while its window asks.
  const [chatDeleteAsked, setChatDeleteAsked] = useState<ChatDeleteAction | null>(null);
  const [revealed, setRevealed] = useState<ReadonlySet<string>>(() => new Set());
  const tTasks = useTranslations('Tasks');
  const [taskFor, setTaskFor] = useState<string | null>(null);
  // v2.2-d: customer tickets, and the message a new ticket is opened from.
  const ticketsOn = workspaceChannels?.tickets === true && isOpen('/tickets');
  const tTickets = useTranslations('CustomerTickets');
  const [ticketFor, setTicketFor] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const { getPresence, getRow, now } = usePresence();
  const [loading, setLoading] = useState(false);
  // The conversation whose first load failed: the thread shows what happened and Retry.
  const [loadFailedFor, setLoadFailedFor] = useState<string | null>(null);
  const [retryToken, setRetryToken] = useState(0);
  const [history, setHistory] = useState<ThreadHistory | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const historyRequestRef = useRef(0);
  const olderRequestRef = useRef(false);
  const prependScrollRef = useRef<{ height: number; top: number } | null>(null);
  const [templates, setTemplates] = useState<MessageTemplate[]>([]);
  const scrollRef = useRef<HTMLDivElement>(null);
  // Whether the agent is reading the end of the thread (new messages then
  // scroll into view) and which conversation the view was last positioned
  // for. Scrolled up into history, a resync or a new message keeps the place.
  const followBottomRef = useRef(true);
  // v3.0-b: the thread shows only the team's notes, until the member leaves the chat, sends something or jumps to a message.
  const notesOnly = useNotesOnly({ on: features?.filters_v2 === true, conversationId: conversation?.id ?? null, messages, jumpNonce: jumpRequest?.nonce ?? null, scrollRef, followBottomRef });
  const showNotesOnly = notesOnly.showNotesOnly;
  const positionedForRef = useRef<string | null>(null);
  const lastShownIdRef = useRef<string | null>(null);
  // The conversation whose newest page is on screen; a fetch for the same
  // one is a silent resync (no spinner, no reset of the history cursor).
  const loadedForRef = useRef<string | null>(null);
  const shownIdsRef = useRef<Set<string>>(new Set());
  const [templateModalOpen, setTemplateModalOpen] = useState(false);
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [reactions, setReactions] = useState<MessageReaction[]>([]);
  // Bumped by conversation_notes events (ids only); the notes panel re-reads on change.
  const [notesRevision, setNotesRevision] = useState(0);
  // Internal notes shown in the thread (the composer's Note tab adds them).
  const threadNotes = useThreadNotes(conversation?.id, notesRevision);
  const tHistory = useTranslations('Inbox.history');
  // System events in the thread (I7): assignments, resolves and reopens, read from the
  // same history the contact panel shows. Re-read when the assignee or status changes.
  const [hideSystem, setHideSystem] = useState(() => {
    try {
      return typeof window !== 'undefined' && window.localStorage.getItem(HIDE_SYSTEM_KEY) === '1';
    } catch {
      return false;
    }
  });
  const toggleHideSystem = () => {
    setHideSystem((prev) => {
      try {
        window.localStorage.setItem(HIDE_SYSTEM_KEY, prev ? '0' : '1');
      } catch {
        // Only the preference is lost.
      }
      return !prev;
    });
  };
  const [handling, setHandling] = useState<{ conversationId: string; events: HandlingEvent[] } | null>(null);
  const handlingFor = conversation?.id;
  const handlingAssignee = conversation?.assigned_agent_id ?? null;
  const handlingStatus = conversation?.status ?? null;
  useEffect(() => {
    // Loaded even while system lines are hidden: the "stepped in" line reads the assignments too.
    if (!handlingFor) return;
    let cancelled = false;
    authFetch(`/api/conversations/${encodeURIComponent(handlingFor)}/handling`, { cache: 'no-store' })
      .then(async (res) => {
        const json = (await res.json().catch(() => null)) as { events?: HandlingEvent[] } | null;
        if (!cancelled && res.ok && Array.isArray(json?.events)) setHandling({ conversationId: handlingFor, events: json.events });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [handlingFor, handlingAssignee, handlingStatus, resyncToken]);
  // WhatsApp calls of this chat (v2.0-d), shown as lines among the messages while calling is on (never on Instagram or website chats).
  const mayHaveCalls = conversationChannel(conversation) === 'whatsapp';
  const [threadCalls, setThreadCalls] = useState<{ conversationId: string; calls: CallListItem[] } | null>(null);
  useEffect(() => {
    if (!handlingFor || !mayHaveCalls || !callingPublicEnabled()) return;
    let cancelled = false;
    authFetch(`/api/calls?conversation_id=${encodeURIComponent(handlingFor)}&limit=100`, { cache: 'no-store' })
      .then(async (res) => {
        const json = (await res.json().catch(() => null)) as { calls?: CallListItem[] } | null;
        if (!cancelled && res.ok && Array.isArray(json?.calls)) setThreadCalls({ conversationId: handlingFor, calls: json.calls });
      })
      // An extra: a failed read shows no call lines.
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [handlingFor, mayHaveCalls, resyncToken]);
  // v2.0-c: nothing while outbound calling is off.
  const { state: callPermission } = useCallPermission(handlingFor, mayHaveCalls ? 'whatsapp' : null);
  // Automatic retries of rate-limited sends (Batch D), keyed by our message id and by Meta's id.
  const [sendRetries, setSendRetries] = useState<{ conversationId: string; map: Map<string, MessageRetry> } | null>(null);
  useEffect(() => {
    if (!handlingFor) return;
    let cancelled = false;
    authFetch(`/api/inbox/send-retries?conversation_id=${encodeURIComponent(handlingFor)}`, { cache: 'no-store' })
      .then(async (res) => {
        const json = (await res.json().catch(() => null)) as { retries?: { message_id: string | null; provider_message_id: string | null; attempts: number; outcome: MessageRetry['outcome']; reason_code?: string | null }[] } | null;
        if (cancelled || !res.ok || !Array.isArray(json?.retries)) return;
        const map = new Map<string, MessageRetry>();
        // Newest first: the first row for a message is its latest outcome.
        for (const row of json.retries) {
          const retry = messageRetryFromLog(row);
          if (!retry) continue;
          if (row.message_id && !map.has(row.message_id)) map.set(row.message_id, retry);
          if (row.provider_message_id && !map.has(row.provider_message_id)) map.set(row.provider_message_id, retry);
        }
        setSendRetries({ conversationId: handlingFor, map });
      })
      // An extra: a failed read shows no retry line.
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [handlingFor, resyncToken]);
  const retryMap = sendRetries && sendRetries.conversationId === handlingFor ? sendRetries.map : null;
  // v1.5-a: the written text of this chat's voice notes; null (nothing shown or asked for) while the switch is off.
  const transcripts = useThreadTranscripts(features?.voice_transcripts ? handlingFor ?? null : null, messages, resyncToken);
  // v3.4-c: this chat's automatic translations, asked for once its messages are there; null while the switch is off.
  const translations = useThreadTranslations(!loading && handlingFor && history?.conversationId === handlingFor ? handlingFor : null, messages, resyncToken);
  const [replyTo, setReplyTo] = useState<ReplyDraft | null>(null);
  // Which attachment the media viewer is showing. Lives here rather than in
  // the bubble so the viewer can page through every image/video in the
  // thread (issue #373). Paired with the conversation it belongs to and read
  // back through that check below, so switching threads closes the viewer
  // without an effect racing the messages refetch.
  const [openMedia, setOpenMedia] = useState<{
    conversationId: string;
    messageId: string;
  } | null>(null);

  // Profiles are bounded by RLS to rows the current user is allowed to
  // see — today that's just the current user, but the dropdown keeps the
  // shape ready for shared-team workspaces without a refactor.
  useEffect(() => {
    let cancelled = false;
    const db = createClient();
    db.from('profiles')
      .select('*')
      .order('full_name')
      .then(({ data, error }) => {
        if (cancelled) return;
        if (error) {
          console.error('Failed to fetch profiles:', error);
          return;
        }
        setProfiles((data as Profile[]) ?? []);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const threadChannel = conversationChannel(conversation);
  const isInstagram = threadChannel === 'instagram';
  // Website chat (v1.2-w3): no 24-hour window, templates, reactions, reply quotes or location.
  const isWebchat = threadChannel === 'webchat';
  // Messenger (v2.3-f): Instagram's 24-hour window; no templates, reactions, location or opt-out list.
  const isMessenger = threadChannel === 'messenger';
  // Sending there: while the workspace state carries it and the Page works, until the server says that it is switched off after all.
  const messengerState = workspaceChannels?.messenger;
  /** Something can answer here by itself, so it can be paused: on Messenger only with flows and AI there (v2.3-g). */
  const hasAutomation = !isMessenger || messengerState?.automation === true;
  const [messengerOff, setMessengerOff] = useState(false);
  const messengerCan = messengerReply({ loading: !workspaceChannels && channelsLoading, on: !!messengerState && !messengerOff,
    pageStatus: messengerPages.find((page) => page.id === conversation?.messenger_page_id)?.status });
  const humanAgent = isMessenger ? messengerState?.humanAgent === true : instagramHumanAgent;
  /** The name of a customer who has none. */
  const nameless = isWebchat ? tList('websiteVisitor') : isMessenger ? tList('facebookUser') : '';
  const lastCustomerAt = useMemo(
    () =>
      messages.reduce(
        (latest, message) => latestCustomerMessageAt(latest, message),
        conversation?.last_customer_message_at ?? null
      ),
    [messages, conversation?.last_customer_message_at]
  );

  // 24-hour session window: closed or not, and (WhatsApp) the time left, shown as a chip in the header.
  const sessionWindow = lastCustomerAt ? getSessionWindow(lastCustomerAt, sessionNow) : null;
  const sessionExpired = isWebchat ? false : !sessionWindow?.active;
  // The header chip: time left to reply. WhatsApp's 24-hour window; on Instagram the 24-hour
  // window or, past it, the 7-day human-agent window (violet); Messenger's hours are the same, and it has no chip while nobody can reply (Page broken, channel off). A closed window shows in the composer.
  const igWindow = isInstagram || isMessenger
    ? instagramWindowBanner(lastCustomerAt ? new Date(lastCustomerAt) : null, humanAgent, new Date(sessionNow))
    : null;
  const headerWindow: { remainingMs: number; humanAgent: boolean } | null = isWebchat || (isMessenger && messengerCan !== 'open') ? null : isInstagram || isMessenger
    ? igWindow && igWindow.kind !== 'closed'
      ? { remainingMs: Math.max(0, igWindow.closesAt.getTime() - sessionNow), humanAgent: igWindow.kind === 'human_agent' }
      : null
    : sessionWindow?.active
      ? { remainingMs: sessionWindow.remainingMs, humanAgent: false }
      : null;
  const headerWindowLabel = headerWindow
    ? headerWindow.humanAgent
      ? tChannel('windowHumanAgent', { time: windowTimeLeft(headerWindow.remainingMs) })
      : isInstagram || isMessenger
        ? tChannel('windowOpen', { time: windowTimeLeft(headerWindow.remainingMs) })
        : tComposer('windowOpen', { time: windowTimeLeft(headerWindow.remainingMs) })
    : '';

  // Store latest callback in a ref so fetchMessages doesn't need to
  // depend on `onMessagesLoaded` — otherwise parent re-renders cause
  // fetchMessages to change → useEffect re-fires → refetch → realtime
  // UPDATE on conversations.unread_count → parent re-renders → LOOP.
  // The ref is written inside an effect so the mutation doesn't happen
  // during render (React 19 refs rule); consumers only read `.current`
  // inside the async fetch completion, which runs after the render.
  const onMessagesLoadedRef = useRef(onMessagesLoaded);
  useEffect(() => {
    onMessagesLoadedRef.current = onMessagesLoaded;
  });

  const conversationId = conversation?.id;
  const hasUnread = (conversation?.unread_count ?? 0) > 0;

  const mediaMessageId =
    openMedia && openMedia.conversationId === conversationId
      ? openMedia.messageId
      : null;
  const handleMediaChange = useCallback(
    (messageId: string | null) => {
      setOpenMedia(
        messageId && conversationId ? { conversationId, messageId } : null
      );
    },
    [conversationId]
  );

  // Fetch messages whenever the selected conversation changes. Kept
  // separate from the unread-reset effect so that incoming messages
  // arriving while the thread is open don't trigger a full refetch —
  // they only flip hasUnread, which only the reset effect listens to.
  useEffect(() => {
    shownIdsRef.current = new Set(messages.map((m) => m.id));
  }, [messages]);

  // Leaving a conversation (or unmounting) invalidates its older-page load in
  // flight, so those messages can never be prepended to another thread.
  useEffect(
    () => () => {
      ++historyRequestRef.current;
      loadedForRef.current = null;
    },
    [conversationId]
  );

  useEffect(() => {
    if (!conversationId) return;

    const db = createClient();
    let cancelled = false;
    // A resync of the thread on screen refreshes it in place: an older-page
    // load in flight stays valid and the spinner never replaces the thread.
    const silent = loadedForRef.current === conversationId;
    if (!silent) {
      loadedForRef.current = null;
      ++historyRequestRef.current;
      olderRequestRef.current = false;
      setLoadingOlder(false);
    }

    (async () => {
      if (!silent) setLoading(true);

      try {
        const { data, error } = await loadMessagePage(db, conversationId);

        if (cancelled) return;

        if (error) {
          console.error('Failed to fetch messages:', error);
          if (!silent) setLoadFailedFor(conversationId);
        } else {
          setLoadFailedFor(null);
          const page = data ?? [];
          onMessagesLoadedRef.current(page, conversationId);
          setHistory((previous) =>
            historyAfterNewestPage(
              silent ? previous : null,
              conversationId,
              page,
              shownIdsRef.current
            )
          );
          loadedForRef.current = conversationId;
        }
      } catch (error) {
        if (!cancelled) {
          console.error('Failed to fetch messages:', error);
          if (!silent) setLoadFailedFor(conversationId);
        }
      } finally {
        if (!cancelled && !silent) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
    // `resyncToken` is included so the parent can force a refetch when
    // the realtime channel reconnects or the tab regains focus —
    // realtime is best-effort and any message events sent while the WS
    // was disconnected or throttled are otherwise lost.
  }, [conversationId, resyncToken, retryToken]);

  /** False: the page could not be read (a jump then stops instead of asking again). */
  const loadOlder = async (): Promise<false | undefined> => {
    if (
      !conversationId ||
      history?.conversationId !== conversationId ||
      !history.before ||
      !history.hasOlder ||
      olderRequestRef.current
    )
      return;
    olderRequestRef.current = true;
    setLoadingOlder(true);
    const generation = historyRequestRef.current;
    try {
      const { data, error } = await loadMessagePage(
        createClient(),
        conversationId,
        history.before
      );
      if (generation !== historyRequestRef.current) return;
      if (error) {
        toast.error(t('historyLoadFailed'));
        return false;
      }
      if (scrollRef.current)
        prependScrollRef.current = {
          height: scrollRef.current.scrollHeight,
          top: scrollRef.current.scrollTop,
        };
      onMessagesLoadedRef.current(data ?? [], conversationId, true);
      setHistory({
        conversationId,
        before: data?.[0],
        hasOlder: (data?.length ?? 0) === MESSAGE_PAGE_SIZE,
      });
    } catch {
      if (generation === historyRequestRef.current)
        toast.error(t('historyLoadFailed'));
      return false;
    } finally {
      if (generation === historyRequestRef.current) {
        olderRequestRef.current = false;
        setLoadingOlder(false);
      }
    }
  };

  const { jumpTo, cancel: cancelJump, pendingId: jumpPendingId } = useJumpToMessage({
    scrollRef,
    messages,
    hasOlder:
      history?.conversationId === conversationId
        ? (history?.hasOlder ?? false)
        : false,
    loadOlder: () => loadOlder().then((read) => (linksOn ? read : undefined)),
    loadingOlder,
    ready: !loading && history?.conversationId === conversationId,
    maxPages: linksOn ? JUMP_MAX_PAGES : undefined,
    onNotFound: (messageId) => {
      // The whole chat is loaded, or the message is loaded and not shown: it is gone or hidden, not too far back.
      const gone = linksOn && (!history?.hasOlder || messages.some((m) => m.id === messageId));
      toast.error(gone ? tTools('messageUnavailable') : tSearch('jumpNotFound'));
    },
  });
  // A jump still loading older pages belongs to the chat it was asked for (runs before the request below, which may be the new chat's).
  useEffect(() => cancelJump(), [conversationId, cancelJump]);
  useEffect(() => {
    if (!jumpRequest) return;
    jumpTo(jumpRequest.messageId);
    onJump?.();
    // Re-run per request (nonce; a link's is always 0, so its message too), not when the hook identity changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jumpRequest?.nonce, jumpRequest?.messageId]);

  const templateNames = useMemo(
    () => templateNamesInMessages(messages).join(','),
    [messages]
  );
  useEffect(() => {
    let cancelled = false;
    if (!templateNames || !conversationId) return;
    // Not the browser's own list: a message already sent keeps its header and buttons after its template is archived (v3.1-d).
    fetchSentTemplates({ conversation: conversationId }, templateNames.split(','))
      .catch(() => [])
      .then((rows) => {
        if (!cancelled) setTemplates(rows);
      });
    return () => {
      cancelled = true;
    };
  }, [templateNames, conversationId]);

  // Reactions fetch — pulls the current state from the DB. Kept separate
  // from the channel subscription below so a `resyncToken` bump just
  // refetches the rows without also tearing down and rebuilding the
  // realtime channel.
  useEffect(() => {
    if (!conversationId) {
      setReactions([]);
      return;
    }
    const db = createClient();
    let cancelled = false;

    (async () => {
      const { data, error } = await db
        .from('message_reactions')
        .select('*')
        .eq('conversation_id', conversationId);
      if (cancelled) return;
      if (error) {
        console.error('Failed to fetch reactions:', error);
        return;
      }
      setReactions((data as MessageReaction[]) ?? []);
    })();

    return () => {
      cancelled = true;
    };
  }, [conversationId, resyncToken]);

  // Reactions and notes realtime subscription per conversation. Subscribing
  // here (not at the page level) keeps the channel scoped to the visible
  // conversation and avoids cross-conversation chatter on a busy inbox. Notes
  // share this channel (one event stream) rather than opening their own: every
  // channel is an EventSource, and a browser allows only a few connections per
  // host, so another stream could stall the page's own requests.
  useEffect(() => {
    if (!conversationId) return;
    const db = createClient();

    const channel = db
      .channel(`reactions:${conversationId}`)
      .on(
        'postgres_changes',
        {
          event: 'INSERT',
          schema: 'public',
          table: 'message_reactions',
          filter: `conversation_id=eq.${conversationId}`,
        },
        (payload) => {
          const row = payload.new as unknown as MessageReaction;
          setReactions((prev) => {
            if (prev.some((r) => r.id === row.id)) return prev;
            // Swap any matching optimistic temp row for the real one so
            // the pill doesn't double up after a successful POST.
            const tempIdx = prev.findIndex(
              (r) =>
                r.id.startsWith('temp-') &&
                r.message_id === row.message_id &&
                r.actor_type === row.actor_type &&
                r.actor_id === row.actor_id
            );
            if (tempIdx >= 0) {
              const copy = prev.slice();
              copy[tempIdx] = row;
              return copy;
            }
            return [...prev, row];
          });
        }
      )
      .on(
        'postgres_changes',
        {
          event: 'UPDATE',
          schema: 'public',
          table: 'message_reactions',
          filter: `conversation_id=eq.${conversationId}`,
        },
        (payload) => {
          const row = payload.new as unknown as MessageReaction;
          setReactions((prev) => prev.map((r) => (r.id === row.id ? row : r)));
        }
      )
      .on(
        'postgres_changes',
        {
          event: 'DELETE',
          schema: 'public',
          table: 'message_reactions',
          filter: `conversation_id=eq.${conversationId}`,
        },
        (payload) => {
          const old = payload.old as Partial<MessageReaction>;
          if (!old?.id) return;
          setReactions((prev) => prev.filter((r) => r.id !== old.id));
        }
      )
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'conversation_notes',
          filter: `conversation_id=eq.${conversationId}`,
        },
        () => setNotesRevision((n) => n + 1)
      )
      .subscribe();

    return () => {
      db.removeChannel(channel);
    };
  }, [conversationId]);

  // Clear any in-progress reply draft when the active conversation changes —
  // a quote pulled from conversation A shouldn't bleed into conversation B.
  useEffect(() => {
    setReplyTo(null);
  }, [conversationId]);

  // Reset the server-side unread_count to 0 whenever an unread count
  // surfaces on the active conversation — covers both (a) opening a
  // conversation that had unread messages and (b) new messages arriving
  // while the user is already viewing the thread (webhook server-bumps
  // unread_count to N+1; the realtime UPDATE propagates it into the
  // client, which re-runs this effect and flips it back to 0).
  //
  // Guarding on hasUnread prevents the eq-update loop: once unread_count
  // is 0 the condition is false, so no further UPDATE is issued.
  useEffect(() => {
    if (!conversationId || !hasUnread || !canSendMessages) return;
    const db = createClient();
    db.rpc('mark_conversation_read', {
      p_conversation_id: conversationId,
    }).then(({ error }) => {
      if (error) console.error('Failed to reset unread_count:', error);
    });
  }, [conversationId, hasUnread, canSendMessages]);

  // Keep the view in place when messages change: an older page keeps the
  // message the agent was reading still; a newly opened thread, or one the
  // agent is reading at the end, scrolls to the newest message. A resync
  // while the agent reads history leaves the scroll position alone.
  useEffect(() => {
    if (scrollRef.current) {
      const el = scrollRef.current;
      const anchor = prependScrollRef.current;
      const opened = positionedForRef.current !== conversationId;
      // The agent's own just-sent message always comes into view.
      const last = messages[messages.length - 1];
      const ownSend = !!last && isTempMessage(last) && last.id !== lastShownIdRef.current;
      if (anchor) el.scrollTop = anchor.top + el.scrollHeight - anchor.height;
      else if (opened || ownSend || followBottomRef.current) el.scrollTop = el.scrollHeight;
      lastShownIdRef.current = last?.id ?? null;
      prependScrollRef.current = null;
      if (opened && messages.length > 0) {
        positionedForRef.current = conversationId ?? null;
        followBottomRef.current = true;
      }
    }
  }, [messages, conversationId]);

  // Translations make the messages taller: a reader at the end stays there.
  useEffect(() => {
    if (translations && followBottomRef.current && scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
  }, [translations]);

  // The catalogue's title for a refused send, for its toast; null keeps the server's own text when the
  // catalogue has nothing better to say (v1.3-l).
  const plainReason = useCallback((payload: unknown, status: number): string | null => {
    const reason = messageFailureReason({ status: 'failed', ...sendFailureFields(payload, status) }, threadChannel);
    return reason && reason.id !== 'no_code' && reason.id !== 'unlisted_code' ? tFailure(`${reason.id}.title`) : null;
  }, [tFailure, threadChannel]);

  // A refused Messenger send in plain words. False: not Messenger, or no code of ours (the general way then).
  const messengerRefused = useCallback((answer: unknown, status: number, fileLost = false): boolean => {
    const failure = isMessenger ? messengerSendFailure(answer, status) : null;
    if (!failure) return false;
    if ((answer as { code?: unknown }).code === 'channel_not_supported') setMessengerOff(true);
    const words = tMessenger(`failure.${failure}`);
    if (failure === 'delivery_uncertain') toast.warning(words);
    // Two of them say themselves what to do with the file.
    else toast.error(t('sendFailed', { reason: words }), fileLost && failure !== 'unsupported_media' && failure !== 'file_too_large' ? { description: tMessenger('attachAgain') } : undefined);
    return true;
  }, [isMessenger, t, tMessenger]);

  // A refused card or sticker says why in the member's language (its codes are not in the failure catalogue).
  const extrasAnswer = useCallback((answer: Record<string, unknown>) => {
    const refusal = extrasRefusalOf(answer);
    return refusal ? { code: refusal, error: tExtras(`refused.${refusal}`) } : answer;
  }, [tExtras]);

  // The chat on the screen now: a group of files goes on to its own chat after the agent opens another one.
  const openChatRef = useRef(conversationId);
  const composerActions = useRef<ComposerActions>(null);
  // A03 (235): a text the server refused for its length waits here for its chat, in memory only, until the reply box of that chat
  // is empty: at once, after a note, or when the chat is opened again. Several come back together. One that came back and was
  // left untouched when the member opened another chat waits again.
  const refusedRef = useRef(new Map<string, { text: string; quote: ReplyDraft | null }[]>());
  const givenRef = useRef(new Map<string, { text: string; quote: ReplyDraft | null }>());
  const giveBack = useCallback((id: string) => {
    const waiting = refusedRef.current.get(id);
    if (!waiting?.length || openChatRef.current !== id) return;
    const refused = { text: waiting.map((one) => one.text).join('\n\n'), quote: waiting[0].quote };
    if (!composerActions.current?.takeBack(refused.text)) return;
    refusedRef.current.delete(id);
    givenRef.current.set(id, refused);
    setReplyTo(refused.quote);
  }, []);
  const keepRefused = useCallback((id: string, words: string) => {
    const given = givenRef.current.get(id);
    givenRef.current.delete(id);
    if (given && given.text === words) refusedRef.current.set(id, [given, ...(refusedRef.current.get(id) ?? [])]);
  }, []);
  // After the effect above that drops the quote of the chat before.
  useEffect(() => {
    openChatRef.current = conversationId;
    if (conversationId) giveBack(conversationId);
  }, [conversationId, giveBack]);

  // handleSend and handleSendMedia resolve true only when the send worked (A02: the composer stops a group there).
  const handleSend = useCallback(
    async (text: string, replyToId?: string, aiSuggestionId?: string, linkPreview?: boolean, quote: ReplyDraft | null = replyTo): Promise<boolean> => {
      if (!conversation) return false;

      const tempId = newTempMessageId();

      // Optimistic update — shows the message immediately with "sending" status
      const optimisticMsg: Message = {
        id: tempId,
        conversation_id: conversation.id,
        sender_type: 'agent',
        content_type: 'text',
        content_text: text,
        status: 'sending',
        created_at: new Date().toISOString(),
        reply_to_message_id: replyToId,
      };
      onNewMessage(optimisticMsg);
      setReplyTo(null);

      try {
        const res = await authFetch('/api/whatsapp/send', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            conversation_id: conversation.id,
            message_type: 'text',
            content_text: text,
            reply_to_message_id: replyToId,
            // Recorded after the send (accepted or edited); never changes it.
            ...(aiSuggestionId ? { ai_suggestion_id: aiSuggestionId } : {}),
            ...(linkPreview ? { link_preview: true } : {}),
            // Messenger: the same press never sends twice.
            ...(isMessenger ? { client_request_id: crypto.randomUUID() } : {}),
          }),
        });

        const answer = await res.json().catch(() => ({}));
        // A03 (235): with the name above it the text is too long. In the member's language, and the text is not lost.
        const withName = !res.ok && answer?.code === 'text_too_long_with_name';
        const payload = withName ? { ...answer, error: tApi('send.tooLongWithName', { max: String(answer.max_length) }) } : answer;
        const update = res.ok ? null : failedSendUpdate(payload, res.status, threadChannel);
        // Messenger refused it for certain and stored nothing (no message_id): the text is not lost either.
        const notStored = isMessenger && !!update && !answer?.message_id && update.status !== 'unknown' && update.failure_reason !== 'outcome_unclear';
        if (withName) reloadCustomerName();
        if (withName || notStored) {
          const waiting = refusedRef.current.get(conversation.id) ?? [];
          if (!waiting.some((one) => one.text === text)) refusedRef.current.set(conversation.id, [...waiting, { text, quote }]);
          giveBack(conversation.id);
        }

        if (update) {
          const reason = plainReason(payload, res.status) ?? (payload?.message || payload?.error || `HTTP ${res.status}`);
          console.error('Failed to send message:', res.status);
          if (!messengerRefused(payload, res.status)) toast.error(t('sendFailed', { reason }));
          // Mark the optimistic bubble as failed so the user sees what happened.
          // An Instagram send whose outcome is unknown is never shown as failed:
          // it may have been delivered (check Instagram before resending).
          onUpdateMessage(tempId, update);
          return false;
        }

        // Success — the realtime INSERT event will replace the temp bubble
        // with the real DB row. If realtime hasn't arrived yet, at least
        // flip status to 'sent' so the UI stops showing "sending".
        onUpdateMessage(tempId, confirmedSendUpdate(payload));
        // Sent after all ("Send again"): it must not come back to be sent twice.
        const waiting = refusedRef.current.get(conversation.id);
        if (waiting) refusedRef.current.set(conversation.id, waiting.filter((one) => one.text !== text));
        return true;
      } catch (err) {
        console.error('Failed to send message:', err);
        const reason = err instanceof Error ? err.message : t('networkError');
        toast.error(t('sendFailed', { reason }));
        onUpdateMessage(tempId, { status: 'failed', failure_reason: 'connection_lost' });
        return false;
      }
    },
    [conversation, giveBack, isMessenger, messengerRefused, onNewMessage, onUpdateMessage, plainReason, replyTo, reloadCustomerName, t, tApi, threadChannel]
  );

  const handleSendMedia = useCallback(
    async (payload: SendMediaPayload): Promise<boolean> => {
      if (!conversation) return false;

      // Documents show their filename in our own bubble (and to the
      // recipient as the Meta caption when no caption was typed); other
      // kinds use the caption as-is. Audio carries no caption.
      const contentText =
        payload.kind === 'document'
          ? payload.caption || payload.filename || t('documentFallback')
          : payload.caption;

      const tempId = newTempMessageId();
      const optimisticMsg: Message = {
        id: tempId,
        conversation_id: conversation.id,
        sender_type: 'agent',
        content_type: payload.kind,
        content_text: contentText,
        media_url: payload.mediaUrl,
        ...(payload.sticker ? { interactive_payload: { sticker: true } as unknown as Message['interactive_payload'] } : {}),
        status: 'sending',
        created_at: new Date().toISOString(),
        reply_to_message_id: payload.replyToId,
      };
      // The composer has cleared the quote itself: one chosen since is for the next message.
      if (openChatRef.current === conversation.id) onNewMessage(optimisticMsg);

      try {
        const res = await authFetch('/api/whatsapp/send', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            conversation_id: conversation.id,
            message_type: payload.sticker ? 'sticker' : payload.kind,
            ...(payload.voice ? { voice: true } : {}),
            media_url: payload.mediaUrl,
            content_text: contentText,
            filename: payload.filename,
            reply_to_message_id: payload.replyToId,
            ...(isMessenger ? { client_request_id: crypto.randomUUID() } : {}),
          }),
        });

        const answer = await res.json().catch(() => ({}));
        const data = payload.sticker ? extrasAnswer(answer) : answer;

        if (!res.ok) {
          const reason = plainReason(data, res.status) ?? (data?.message || data?.error || `HTTP ${res.status}`);
          console.error('Failed to send media:', res.status);
          if (!messengerRefused(data, res.status, !data?.message_id)) toast.error(t('sendFailed', { reason }));
          const update = failedSendUpdate(data, res.status, threadChannel);
          onUpdateMessage(tempId, update);
          // Unclear, on any channel: the provider may have taken the message and still read the file, so keep it.
          if (update.status === 'unknown' || update.failure_reason === 'outcome_unclear') return false;
          // Messenger stored the failed message (its id came back): the bubble still shows the file.
          if (isMessenger && update.id) return false;
          // The upload never reached the recipient — GC the orphaned
          // object rather than leaving it in the public bucket forever.
          if (payload.path)
            void deleteAccountMedia(CHAT_MEDIA_BUCKET, payload.path).catch(
              () => {}
            );
          return false;
        }

        onUpdateMessage(tempId, confirmedSendUpdate(data));
        return true;
      } catch (err) {
        console.error('Failed to send media:', err);
        const reason = err instanceof Error ? err.message : t('networkError');
        toast.error(t('sendFailed', { reason }));
        // No answer: the message may have gone, so the file stays.
        onUpdateMessage(tempId, { status: 'failed', failure_reason: 'connection_lost' });
        return false;
      }
    },
    [conversation, extrasAnswer, isMessenger, messengerRefused, onNewMessage, onUpdateMessage, plainReason, t, threadChannel]
  );

  const handleSendInteractive = useCallback(
    async (payload: InteractiveMessagePayload, replyToId?: string) => {
      if (!conversation) return;

      const tempId = newTempMessageId();
      // Optimistic bubble — renders the buttons/list immediately via the
      // interactive_payload, same as the persisted row will.
      const optimisticMsg: Message = {
        id: tempId,
        conversation_id: conversation.id,
        sender_type: 'agent',
        content_type: 'interactive',
        content_text: payload.body,
        interactive_payload: payload,
        status: 'sending',
        created_at: new Date().toISOString(),
        reply_to_message_id: replyToId,
      };
      onNewMessage(optimisticMsg);

      try {
        const res = await authFetch('/api/whatsapp/send', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            conversation_id: conversation.id,
            message_type: 'interactive',
            interactive_payload: payload,
            reply_to_message_id: replyToId,
          }),
        });

        const data = await res.json().catch(() => ({}));

        if (!res.ok) {
          const reason = plainReason(data, res.status) ?? (data?.error || `HTTP ${res.status}`);
          console.error('Failed to send interactive message:', res.status);
          toast.error(t('sendFailed', { reason }));
          onUpdateMessage(tempId, failedSendUpdate(data, res.status));
          return;
        }

        onUpdateMessage(tempId, confirmedSendUpdate(data));
      } catch (err) {
        console.error('Failed to send interactive message:', err);
        const reason = err instanceof Error ? err.message : t('networkError');
        toast.error(t('sendFailed', { reason }));
        onUpdateMessage(tempId, { status: 'failed', failure_reason: 'connection_lost' });
      }
    },
    [conversation, onNewMessage, onUpdateMessage, plainReason, t]
  );

  // Resolve / reopen. Writing `status` is enough: the conversation_lifecycle
  // trigger moves lifecycle_state (closed → resolved, reopen → requesting or
  // assigned) and stamps resolved_at / reopened_count.
  const saveStatus = useCallback(async (id: string, next: ConversationStatus, byKey: boolean, reasonId: string | null): Promise<CloseResult> => {
    // v3.0-a: with a resolve switch on, the server closes the chat and runs what follows (handback, summary note).
    const patch = next === 'closed' ? await closeConversation(id, reasonId, features) : null;
    if (patch && !patch.ok && patch.result !== 'failed') return patch.result;
    if (patch ? !patch.ok : !(await saveConversation(id, { status: next }))) {
      toast.error(t('resolveFailed'));
      return 'failed';
    }
    onStatusChange(id, next);
    if (patch?.ok && patch.handedBack) {
      onConversationPatch?.(id, patch.conversation);
      toast.success(tResolve('handedBack'));
    } else if (byKey) {
      // The button changes under the member's hand; after the key a screen reader has only this.
      toast.success(tRow(next === 'closed' ? 'closed' : 'reopened'));
    }
    return 'done';
  }, [features, onConversationPatch, onStatusChange, t, tResolve, tRow]);
  // Chat id -> the E key was pressed once more while its status was being saved; null while nothing is being saved yet
  // (a closing reason is asked for), when a press means nothing.
  const pressedAgain = useRef(new Map<string, boolean | null>());
  const handleResolveToggle = useCallback(async (byKey = false) => {
    if (!conversation) return;
    const { id } = conversation;
    const presses = pressedAgain.current;
    if (presses.has(id)) {
      if (byKey && presses.get(id) !== null) presses.set(id, true);
      return;
    }
    presses.set(id, null);
    let next: ConversationStatus = conversation.status === 'closed' ? 'open' : 'closed';
    const save = async (reasonId: string | null): Promise<CloseResult> => {
      presses.set(id, false);
      setResolvingIds((prev) => [...prev, id]);
      try {
        const result = await saveStatus(id, next, byKey, reasonId);
        if (result !== 'done') presses.set(id, null);
        return result;
      } finally {
        setResolvingIds((prev) => prev.filter((one) => one !== id));
      }
    };
    const change = async () => (next === 'closed'
      ? closing.close({ chatId: id, name: contact ? safeName(contact.name) || contactHandle(contact) : undefined }, save)
      : (await save(null)) === 'done');
    try {
      // The live event can show the new status before the save has ended, so a second E is kept and done after it,
      // but only while its chat is still the open one.
      while ((await change()) && presses.get(id) && openChatRef.current === id) next = next === 'closed' ? 'open' : 'closed';
    } finally {
      presses.delete(id);
    }
  }, [conversation, contact, closing, saveStatus]);

  // A03 (205): the assign menu also opens with the A key.
  const [assignOpen, setAssignOpen] = useState(false);
  const loadOpenCounts = openCounts.load;
  const changeAssignOpen = useCallback((open: boolean) => {
    setAssignOpen(open);
    loadOpenCounts(open);
  }, [loadOpenCounts]);
  const shown = !!conversation && !!contact;
  useImperativeHandle(actionsRef, () => ({
    toggleResolved: () => void handleResolveToggle(true),
    openAssign: () => {
      if (shown) changeAssignOpen(true);
    },
    writeReply: (text) => composerActions.current?.writeReply(text),
  }), [handleResolveToggle, shown, changeAssignOpen]);

  // WhatsApp opens Meta-approved templates; Instagram (which has none) opens the
  // workspace's saved card and button messages.
  const [igTemplatesOpen, setIgTemplatesOpen] = useState(false);
  // An alert or link can open another chat under an open window: what it was opened for must never reach the next customer.
  const [windowsFor, setWindowsFor] = useState(conversationId);
  if (windowsFor !== conversationId) {
    setWindowsFor(conversationId);
    setTemplateModalOpen(false);
    setIgTemplatesOpen(false);
    setAssignOpen(false);
    setReminderOpen(false);
    setExportOpen(false);
    setBlockOpen(false);
    spam.ask(null);
    setHideFor(null);
    setChatDeleteAsked(null);
    setTaskFor(null);
    setTicketFor(null);
    setSearchOpen(false);
    setToolPanel(null);
    setSelected(null);
  }
  const [clearedSeen, setClearedSeen] = useState(clearedRevision);
  if (clearedSeen !== clearedRevision) {
    setClearedSeen(clearedRevision);
    setSearchOpen(false);
    setSelected(null);
  }
  const handleOpenTemplates = useCallback(() => {
    if (isWebchat || isMessenger) return;
    if (isInstagram) setIgTemplatesOpen(true);
    else setTemplateModalOpen(true);
  }, [isInstagram, isWebchat, isMessenger]);

  const handleSendIgTemplate = useCallback(
    async (template: InstagramTemplate) => {
      if (!conversation) return;
      const tempId = newTempMessageId();
      const cards = 'cards' in template.payload ? template.payload.cards : null;
      const optimistic: Message = {
        id: tempId,
        conversation_id: conversation.id,
        sender_type: 'agent',
        content_type: 'interactive',
        content_text: cards ? cards[0]?.title : ('text' in template.payload ? template.payload.text : undefined),
        interactive_payload: (cards
          ? { kind: 'cards', cards, ig: { generic_template: true } }
          : { kind: 'buttons', body: (template.payload as { text: string }).text,
              buttons: (template.payload as { buttons: { type: string; title: string; url?: string }[] }).buttons.map((b) =>
                b.type === 'web_url' ? { url: b.url, title: b.title } : { id: b.title, title: b.title }),
              ig: { button_template: true } }) as unknown as Message['interactive_payload'],
        status: 'sending',
        created_at: new Date().toISOString(),
      };
      onNewMessage(optimistic);
      try {
        const res = await authFetch('/api/whatsapp/send', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ conversation_id: conversation.id, message_type: 'ig_template', template_id: template.id }),
        });
        const payload = await res.json().catch(() => ({}));
        if (!res.ok) {
          const reason = plainReason(payload, res.status) ?? (payload?.message || payload?.error || `HTTP ${res.status}`);
          toast.error(t('sendFailed', { reason }));
          // An outcome Meta left unclear is never shown as failed: check Instagram before resending.
          onUpdateMessage(tempId, failedSendUpdate(payload, res.status));
          return;
        }
        onUpdateMessage(tempId, confirmedSendUpdate(payload));
      } catch (err) {
        const reason = err instanceof Error ? err.message : t('networkError');
        toast.error(t('sendFailed', { reason }));
        onUpdateMessage(tempId, { status: 'failed', failure_reason: 'connection_lost' });
      }
    },
    [conversation, onNewMessage, onUpdateMessage, plainReason, t]
  );

  const handleSendTemplate = useCallback(
    async (
      template: MessageTemplate,
      values: TemplateSendValues
    ) => {
      if (!conversation) return;

      const renderedBody = renderTemplateBody(template.body_text, values.body);
      const tempId = newTempMessageId();

      const optimisticMsg: Message = {
        id: tempId,
        conversation_id: conversation.id,
        sender_type: 'agent',
        content_type: 'template',
        content_text: renderedBody,
        template_name: template.name,
        status: 'sending',
        created_at: new Date().toISOString(),
      };
      onNewMessage(optimisticMsg);

      try {
        const res = await authFetch('/api/whatsapp/send', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            conversation_id: conversation.id,
            message_type: 'template',
            template_name: template.name,
            template_language: template.language,
            // Structured params drive the new send-builder path
            // (header media + URL button substitution). Body values
            // are mirrored under both shapes so the route can fall
            // back if the template row isn't found locally.
            // Location, offer end, one-time code and carousel card
            // values ride along with the picker's other values.
            template_message_params: values,
            template_params: values.body,
            content_text: renderedBody,
          }),
        });

        const payload = await res.json().catch(() => ({}));

        if (!res.ok) {
          const reason = plainReason(payload, res.status) ?? (payload?.error || `HTTP ${res.status}`);
          console.error('Failed to send template:', res.status);
          toast.error(t('sendTemplateFailed', { reason }));
          onUpdateMessage(tempId, failedSendUpdate(payload, res.status));
          return;
        }

        onUpdateMessage(tempId, confirmedSendUpdate(payload));
        if (workspaceChannels?.composerTools) void reportTemplateUsed(template.id);
      } catch (err) {
        console.error('Failed to send template:', err);
        const reason = err instanceof Error ? err.message : t('networkError');
        toast.error(t('sendTemplateFailed', { reason }));
        onUpdateMessage(tempId, { status: 'failed', failure_reason: 'connection_lost' });
      }
    },
    [conversation, onNewMessage, onUpdateMessage, plainReason, t, workspaceChannels?.composerTools]
  );

  // Build a quick id → Message map so reply quotes can be rendered without
  // an extra fetch — the thread already holds the full conversation.
  const messagesById = useMemo(() => {
    const map = new Map<string, Message>();
    for (const m of messages) map.set(m.id, m);
    return map;
  }, [messages]);

  // Images + videos in the thread, in order — the set the media viewer
  // pages through with ← / →.
  const mediaGallery = useMemo(() => collectMediaGallery(messages), [messages]);
  // The header lead chip re-reads the assessment when the customer writes, not on the team's own sends.
  const customerMessageCount = useMemo(() => messages.filter((m) => m.sender_type === 'customer').length, [messages]);

  // Bucket reactions by their target message_id for O(1) per-bubble lookup.
  const reactionsByMessageId = useMemo(() => {
    const map = new Map<string, MessageReaction[]>();
    for (const r of reactions) {
      const bucket = map.get(r.message_id);
      if (bucket) bucket.push(r);
      else map.set(r.message_id, [r]);
    }
    return map;
  }, [reactions]);

  const contactDisplayName =
    safeName(contact?.name) || (contact ? handleOn(threadChannel, contact) : '') || nameless || t('customer');

  // Author label for a quoted message: "You" when we sent the parent,
  // contact name when the customer sent it.
  const authorLabelFor = useCallback(
    (m: Message): string => {
      const isAgentMsg = m.sender_type === 'agent' || m.sender_type === 'bot';
      return isAgentMsg ? t('you') : contactDisplayName;
    },
    [contactDisplayName, t]
  );

  const quoteOf = useCallback(
    (msg: Message): ReplyDraft => ({ id: msg.id, authorLabel: authorLabelFor(msg), preview: buildReplyPreview(msg, tQuote, extrasOn) }),
    [authorLabelFor, extrasOn, tQuote]
  );
  const handleStartReply = useCallback((msg: Message) => setReplyTo(quoteOf(msg)), [quoteOf]);

  // Single reaction-set primitive. emoji === "" removes; otherwise adds/swaps.
  // The "toggle" semantic (pill click) is computed at the call site where the
  // current reactions for the bubble are already in scope — keeps this
  // function dependency-free w.r.t. the reaction list.
  const postReaction = useCallback(
    async (messageId: string, emoji: string) => {
      if (!user?.id || !conversation) {
        console.warn('[reactions] missing user or conversation');
        return;
      }
      if (messageId.startsWith('temp-')) {
        toast.error(t('waitForSending'));
        return;
      }

      const convId = conversation.id;
      const userId = user.id;
      let snapshot: MessageReaction[] = [];

      // Functional updater — captures the freshest reactions list, never a
      // stale closure. Snapshot stored for rollback on POST failure.
      setReactions((prev) => {
        snapshot = prev;
        const own = prev.find(
          (r) =>
            r.message_id === messageId &&
            r.actor_type === 'agent' &&
            r.actor_id === userId
        );
        if (emoji === '') return own ? prev.filter((r) => r !== own) : prev;
        if (own) return prev.map((r) => (r === own ? { ...own, emoji } : r));
        return [
          ...prev,
          {
            id: newTempMessageId(),
            message_id: messageId,
            conversation_id: convId,
            actor_type: 'agent',
            actor_id: userId,
            emoji,
            created_at: new Date().toISOString(),
          },
        ];
      });

      try {
        const res = await authFetch('/api/whatsapp/react', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ message_id: messageId, emoji }),
        });
        if (!res.ok) {
          const payload = await res.json().catch(() => ({}));
          throw new Error(payload?.error || `HTTP ${res.status}`);
        }
      } catch (err) {
        const reason = err instanceof Error ? err.message : t('networkError');
        toast.error(t('reactionFailed', { reason }));
        setReactions(snapshot);
      }
    },
    [conversation, user?.id, t]
  );

  // v2.4-j: hide (POST) or show to the team again (DELETE, admins). Owners and admins keep the row, collapsed;
  // for anyone else it is marked hidden here and no longer rendered.
  const changeHidden = useCallback(
    async (message: Message, hide: boolean) => {
      try {
        const res = await authFetch(`/api/inbox/messages/${encodeURIComponent(message.id)}/hide`, { method: hide ? 'POST' : 'DELETE' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        onUpdateMessage(message.id, hide ? { hidden_at: new Date().toISOString(), hidden_by: user?.id ?? null } : { hidden_at: null, hidden_by: null });
        if (!hide) setRevealed((prev) => { const next = new Set(prev); next.delete(message.id); return next; });
        toast.success(tHidden(hide ? 'hidden' : 'shown'));
        // The server leaves hidden messages out of the starred list.
        reloadStars();
      } catch {
        toast.error(tHidden('failed'));
      }
    },
    [onUpdateMessage, tHidden, user?.id, reloadStars]
  );

  const handleAssignChange = useCallback(
    async (agentId: string | null) => {
      if (!conversation) return;

      if (!(await saveConversation(conversation.id, { assigned_agent_id: agentId }))) {
        toast.error(t('assignmentUpdateFailed'));
        return;
      }

      onAssignChange(conversation.id, agentId);
    },
    [conversation, onAssignChange, t]
  );

  // Share a place (WhatsApp location message), optimistic like a text.
  const handleSendLocation = useCallback(
    async (location: SendLocationPayload, replyToId?: string) => {
      if (!conversation) return;
      const tempId = newTempMessageId();
      onNewMessage({
        id: tempId,
        conversation_id: conversation.id,
        sender_type: 'agent',
        content_type: 'location',
        content_text: [location.name, location.address].filter(Boolean).join(' · ') || undefined,
        interactive_payload: { location } as unknown as Message['interactive_payload'],
        status: 'sending',
        created_at: new Date().toISOString(),
        reply_to_message_id: replyToId,
      });
      setReplyTo(null);
      try {
        const res = await authFetch('/api/whatsapp/send', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ conversation_id: conversation.id, message_type: 'location', location, reply_to_message_id: replyToId }),
        });
        const payload = await res.json().catch(() => ({}));
        if (!res.ok) {
          toast.error(t('sendFailed', { reason: plainReason(payload, res.status) ?? (payload?.error || `HTTP ${res.status}`) }));
          onUpdateMessage(tempId, failedSendUpdate(payload, res.status));
          return;
        }
        onUpdateMessage(tempId, confirmedSendUpdate(payload));
      } catch (err) {
        toast.error(t('sendFailed', { reason: err instanceof Error ? err.message : t('networkError') }));
        onUpdateMessage(tempId, { status: 'failed', failure_reason: 'connection_lost' });
      }
    },
    [conversation, onNewMessage, onUpdateMessage, plainReason, t]
  );

  // Contact cards (A02, 244), optimistic like a place.
  const handleSendContacts = useCallback(
    async ({ contacts, cards }: SendContactsPayload, replyToId?: string) => {
      if (!conversation) return;
      const tempId = newTempMessageId();
      onNewMessage({
        id: tempId,
        conversation_id: conversation.id,
        sender_type: 'agent',
        content_type: 'interactive',
        content_text: contactCardsText(cards) ?? undefined,
        interactive_payload: { contacts: cards } as unknown as Message['interactive_payload'],
        status: 'sending',
        created_at: new Date().toISOString(),
        reply_to_message_id: replyToId,
      });
      try {
        const res = await authFetch('/api/whatsapp/send', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ conversation_id: conversation.id, message_type: 'contacts', contacts, reply_to_message_id: replyToId }),
        });
        const payload = extrasAnswer(await res.json().catch(() => ({})));
        if (!res.ok) {
          toast.error(t('sendFailed', { reason: plainReason(payload, res.status) ?? String(payload?.error || `HTTP ${res.status}`) }));
          onUpdateMessage(tempId, failedSendUpdate(payload, res.status));
          return;
        }
        onUpdateMessage(tempId, confirmedSendUpdate(payload));
      } catch (err) {
        toast.error(t('sendFailed', { reason: err instanceof Error ? err.message : t('networkError') }));
        onUpdateMessage(tempId, { status: 'failed', failure_reason: 'connection_lost' });
      }
    },
    [conversation, extrasAnswer, onNewMessage, onUpdateMessage, plainReason, t]
  );

  // More menu: mark unread. An open chat reads itself, so the page closes it too.
  const handleMarkUnread = useCallback(async () => {
    if (!conversation || busyAction) return;
    setBusyAction(true);
    try {
      const res = await authFetch(`/api/conversations/${encodeURIComponent(conversation.id)}/unread`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ unread: true }),
      });
      if (!res.ok) throw new Error('unread');
      toast.success(t('markedUnread'));
      onMarkedUnread?.(conversation.id);
    } catch {
      toast.error(t('actionFailed'));
    } finally {
      setBusyAction(false);
    }
  }, [conversation, busyAction, onMarkedUnread, t]);

  // More menu: the export window (v3.0-f), or the chat as a CSV file while CHAT_EXPORT_V2_ENABLED is off.
  const handleExport = useCallback(async () => {
    if (!conversation || busyAction) return;
    setBusyAction(true);
    try {
      if (await loadChatExports(conversation.id)) {
        setExportOpen(true);
        return;
      }
      const res = await authFetch(`/api/conversations/${encodeURIComponent(conversation.id)}/export`, { cache: 'no-store' });
      if (!res.ok) throw new Error('export');
      toast.success(t('exported', { name: await saveResponse(res) }));
    } catch {
      toast.error(t('exportFailed'));
    } finally {
      setBusyAction(false);
    }
  }, [conversation, busyAction, t]);

  // More menu and banner: pause automated replies until resumed, or resume them.
  const automationPaused = pauseActive(conversation);
  const automationResumesAt = automationPaused ? conversation?.bot_paused_until ?? null : null;
  // v1.1-c: the running pause is the one a reply from the WhatsApp Business phone app started.
  const phoneAppPaused = automationPaused && phoneAppPause(conversation);
  const format = useFormatter();
  // A timed pause ends by itself: re-render then, so the banner goes without a reload.
  const [, setPauseTick] = useState(0);
  useEffect(() => {
    if (!automationResumesAt) return;
    const ms = new Date(automationResumesAt).getTime() - Date.now();
    if (!(ms > 0)) return;
    const timer = setTimeout(() => setPauseTick((n) => n + 1), Math.min(ms + 500, 2_147_000_000));
    return () => clearTimeout(timer);
  }, [automationResumesAt]);
  const setAutomation = useCallback(async (pause: boolean, minutes: number | null = null) => {
    if (!conversation || busyAction) return;
    setBusyAction(true);
    try {
      const res = await authFetch('/api/inbox/pause', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ conversation_id: conversation.id, action: pause ? 'pause' : 'resume', scope: 'conversation', ...(pause ? { minutes } : {}) }),
      });
      if (!res.ok) throw new Error('pause');
      const json = (await res.json()) as { paused: boolean; until: string | null; assigned_agent_id: string | null };
      onConversationPatch?.(conversation.id, { bot_paused: json.paused, bot_paused_until: json.until,
        assigned_agent_id: json.assigned_agent_id, ...(pause ? {} : { ai_autoreply_disabled: false }) } as Partial<Conversation>);
      toast.success(!json.paused ? t('automationResumedToast') : json.until
        ? t('automationResumesToast', { time: format.dateTime(new Date(json.until), { dateStyle: 'medium', timeStyle: 'short' }) })
        : t('automationPausedToast'));
    } catch {
      toast.error(tPause('failed'));
    } finally {
      setBusyAction(false);
    }
  }, [conversation, busyAction, onConversationPatch, t, tPause, format]);

  // Block (no automated messages, flows or AI replies; the chat closes) or unblock.
  const setBlocked = useCallback(async (block: boolean) => {
    if (!conversation || !contact || busyAction) return;
    setBusyAction(true);
    try {
      const now = new Date().toISOString();
      const db = createClient();
      const { error } = await db.from('contacts').update({ blocked_at: block ? now : null, updated_at: now }).eq('id', contact.id);
      if (error) throw new Error('block');
      onContactUpdated?.({ ...contact, blocked_at: block ? now : null });
      if (block && conversation.status !== 'closed') {
        if (await saveConversation(conversation.id, { status: 'closed' })) onStatusChange(conversation.id, 'closed');
      }
      const name = safeName(contact.name) || handleOn(threadChannel, contact) || nameless;
      toast.success(block ? t('blockedToast', { name }) : t('unblockedToast', { name }));
    } catch {
      toast.error(t('actionFailed'));
    } finally {
      setBusyAction(false);
      setBlockOpen(false);
    }
  }, [conversation, contact, busyAction, onContactUpdated, onStatusChange, t, threadChannel, nameless]);

  // Keep the empty and selected thread surfaces consistent.
  if (!conversation || !contact) {
    return (
      <div
        className={cn(
          'studio-thread-empty flex flex-1 flex-col items-center justify-center px-6 text-center',
          THREAD_BG_CLASSES
        )}
        data-support-area="inbox.thread.empty"
      >
        <div className="studio-empty-icon bg-muted text-muted-foreground flex size-14 items-center justify-center rounded-2xl">
          <MessageSquare
            className="size-6"
            strokeWidth={1.25}
            aria-hidden="true"
          />
        </div>
        <h3 className="text-foreground mt-4 text-[15px] font-semibold">
          {t('selectConversation')}
        </h3>
        {onStartNew && (
          <button
            type="button"
            onClick={onStartNew}
            className="border-border hover:bg-muted mt-4 inline-flex h-8 items-center gap-1.5 rounded-full border px-3.5 text-[13px] font-semibold transition-colors duration-150"
          >
            <SquarePen className="size-3.5" aria-hidden />
            {t('newMessage')}
          </button>
        )}
      </div>
    );
  }

  const displayName = safeName(contact.name) || handleOn(threadChannel, contact) || nameless;
  const contactBlocked = !!contact.blocked_at;
  // "Send again" on a refused text: a normal new send. The quote being written in the composer stays.
  const handleRetry = (message: Message) => {
    const quotedId = message.reply_to_message_id ?? undefined;
    const quoted = quotedId ? messagesById.get(quotedId) : undefined;
    // The quote of this text, not the one in the composer, comes back with it when it is refused.
    void handleSend(message.content_text ?? '', quotedId, undefined, undefined,
      quoted ? quoteOf(quoted) : quotedId ? { id: quotedId, authorLabel: t('unknown'), preview: tQuote('message') } : null);
    setReplyTo(replyTo);
  };
  const handlingEvents = handling && handling.conversationId === conversationId ? handling.events : [];
  const systemEvents = hideSystem ? [] : handlingEvents;
  const steppedIn = steppedInMessages(messages, handlingEvents);
  const messageGroups = groupTimelineByDate(
    showNotesOnly ? buildTimeline([], threadNotes.notes, false) : buildTimeline(messages, threadNotes.notes, history?.conversationId === conversationId && !!history?.hasOlder, systemEvents,
      threadCalls && threadCalls.conversationId === conversationId ? threadCalls.calls : [],
      callPermission?.events),
    workspaceZone
  );
  const conversationLabels = folders?.context.labelsByConversation?.get(conversation.id);
  const toggleLabel = async (labelId: string, on: boolean) => {
    if (!folders) return;
    if (!(await folders.setLabel(conversation.id, labelId, on))) toast.error(t('labelFailed'));
  };
  // Favourites are personal, so every member may mark one (moved here from the panel's Labels).
  const isFavourite = folders?.favouriteIds.has(conversation.id) ?? false;
  const toggleFavourite = async () => {
    if (!folders) return;
    if (!(await folders.setFavourite(conversation.id, !isFavourite))) toast.error(tSidebar('saveError'));
  };
  const isAdmin = accountRole === 'owner' || accountRole === 'admin';
  const memberNames = new Map(profiles.map((p) => [p.user_id, p.full_name?.trim() || '']));
  // Who sent an outgoing message: the member (by sender_id), automation, or the team when
  // the send predates sender attribution. Null for the customer's own messages.
  const senderLabel = (m: Message): string | null => {
    if (m.sender_type === 'bot') {
      if (m.ai_generated) return t('senderAi');
      const broadcast = broadcastOrigin(m.interactive_payload);
      if (broadcast) return broadcast.name ? t('senderBroadcastNamed', { name: broadcast.name }) : t('senderBroadcast');
      return t('senderAutomation');
    }
    if (m.sender_type !== 'agent') return null;
    if (m.coexistence_origin === 'echo') return t('senderPhoneApp');
    if (!m.sender_id) return t('senderTeam');
    return memberNames.get(m.sender_id) || t('senderFormerMember');
  };
  // Instagram shows its Sent / Seen line under the newest message the business sent only.
  const lastOutgoingId = isInstagram
    ? [...messages].reverse().find((m) => m.sender_type === 'agent' || m.sender_type === 'bot')?.id
    : undefined;
  const assignedAgentId = conversation.assigned_agent_id ?? null;
  const currentAssignee = profiles.find((p) => p.user_id === assignedAgentId);
  const assignLabel = assignedAgentId
    ? (currentAssignee?.full_name ?? t('assigned'))
    : t('assign');
  const isResolved = conversation.status === 'closed';
  const noteMembers = profiles.map((p) => ({
    id: p.user_id,
    name: p.full_name || '',
  }));
  const closeToolPanel = () => {
    setToolPanel(null);
    moreRef.current?.focus();
  };
  const openToolPanel = (panel: 'starred' | 'files') => {
    menuOpensTool.current = true;
    setNotesOpen(false);
    setToolPanel(panel);
  };
  // A01: jump from the search bar, the starred list or the files. Nothing may cover the message it leads to.
  const jumpInChat = (messageId: string) => {
    notesOnly.showAll();
    if (toolPanel && !window.matchMedia('(min-width: 640px)').matches) closeToolPanel();
    jumpTo(messageId);
  };
  const closeSearch = () => {
    setSearchOpen(false);
    // The header's search button is hidden in a narrow thread, where the menu opened the bar.
    (searchButtonRef.current?.offsetParent ? searchButtonRef.current : moreRef.current)?.focus();
  };
  const copyLink = async (messageId?: string) => {
    try {
      await navigator.clipboard.writeText(chatLink(window.location.origin, conversation.id, messageId));
      toast.success(tTools('linkCopied'));
    } catch {
      toast.error(tTools('linkCopyFailed'));
    }
  };
  const refusalOf = (message: Message): string | undefined => {
    if (isTempMessage(message)) return tTools('forward.refusal.sending');
    const refusal = forwardRefusal(message, extrasOn);
    return refusal ? tTools(`forward.refusal.${refusal}`) : undefined;
  };
  const toggleSelected = (messageId: string) =>
    setSelected((prev) => {
      if (!prev) return prev;
      const next = new Set(prev);
      if (!next.delete(messageId) && next.size < MAX_FORWARD_MESSAGES) next.add(messageId);
      return next;
    });
  const startForward = (message: Message) => {
    setSelected(new Set([message.id]));
    // The message's own menu is gone while messages are chosen.
    requestAnimationFrame(() => selectBarRef.current?.focus());
  };
  const endForward = () => {
    const first = messages.find((m) => selected?.has(m.id))?.id;
    setSelected(null);
    // Back to the menu of the message the forward started from, or the chat's own menu.
    requestAnimationFrame(() => {
      const button = first ? scrollRef.current?.querySelector<HTMLElement>(`${messageElementSelector(first)} [data-message-more]`) : null;
      (button ?? moreRef.current)?.focus({ preventScroll: true });
    });
  };
  // A message hidden or erased since it was chosen is not sent.
  const chosenMessages = selected ? messages.filter((m) => selected.has(m.id) && !refusalOf(m)) : [];

  return (
    // `min-w-0` is load-bearing: the page already puts min-w-0 on the
    // thread's flex *wrapper* (issue #165), but this root keeps the
    // default `min-width: auto`, so a single wide message (long unbroken
    // URL/word) expands the whole thread past its flex share and the chat
    // paints on top of the contact sidebar at lg+ — outgoing bubbles get
    // clipped and the hover toolbar overlaps the Tags panel. Letting the
    // root shrink lets the bubbles' break-words / max-w caps apply.
    // Issue #257.
    <WhatsAppFormatting value={chatToolsOn && threadChannel === 'whatsapp'}>
    <div className={cn('flex min-w-0 flex-1 flex-col', THREAD_BG_CLASSES)} data-thread-channel={threadChannel} data-support-redact="">
      {/* One-line header. The thread is a size container, so what shows depends on
          the room the thread actually has (the list and contact panel take their
          share), not on the window: the name and Resolve / assignee / ⋯ always fit;
          the handle row's extras appear as space allows. */}
      <div className="studio-thread-header border-border bg-card flex min-h-14 flex-wrap items-center gap-x-2 gap-y-1.5 border-b px-2 py-1.5 @md:flex-nowrap @md:gap-3 @md:px-4" data-support-area="inbox.thread.header">
        <div className="flex min-w-0 flex-1 items-center gap-2 @md:gap-3">
          {/* Back to the list — below lg, where the list and thread take turns. */}
          {onBack && (
            <button
              type="button"
              onClick={onBack}
              aria-label={t('backToConversations')}
              className="mobile-bar-circle glass text-foreground flex size-11 shrink-0 items-center justify-center rounded-full lg:hidden"
            >
              <ChevronLeft className="size-6 rtl:-scale-x-100" />
            </button>
          )}
          {/* The contact: tapping the name (or avatar) opens their details, like the panel button
              on the right. The assignee sits under the name (ManyChat). The heading stays
              outside the button so screen readers can still jump to it. */}
          <h2 className="sr-only">{displayName}</h2>
          <div className="-my-1 flex min-w-0 shrink items-center gap-2.5 py-1 ps-1 @md:gap-3">
            <span
              aria-hidden
              onClick={onToggleContactPanel}
              className={cn(
                // Under 352px the name needs this room more than the initials do.
                'relative hidden size-10 shrink-0 items-center justify-center rounded-full text-sm font-semibold @[22rem]:flex',
                onToggleContactPanel && 'cursor-pointer',
                avatarTone(contact.name || displayName)
              )}
            >
              {initials(displayName)}
            </span>
            <span className="flex min-w-0 flex-col">
              <span className="flex min-w-0 items-center gap-1.5">
              <button
                type="button"
                data-thread-who
                aria-label={`${displayName}: ${contactPanelOpen ? t('hideContact') : t('showContact')}`}
                onClick={onToggleContactPanel}
                disabled={!onToggleContactPanel}
                aria-expanded={onToggleContactPanel ? contactPanelOpen : undefined}
                title={contactPanelOpen ? t('hideContact') : t('showContact')}
                className="text-foreground -mx-1 min-w-0 truncate rounded-md px-1 text-start text-[15px] leading-5 font-semibold transition-colors duration-150 hover:bg-muted/60 disabled:pointer-events-none"
              >
                <Bdi>{displayName}</Bdi>
              </button>
              {/* The channel, as a dot; the side panel names it with the number and consent. */}
              <ChannelGlyph channel={threadChannel} title={tChannel(threadChannel)} className="size-4" />
              </span>
              <span className="flex min-w-0 items-center gap-1.5 text-xs leading-4">
                {/* Assignee: a small menu under the name; it never wraps. */}
                <DropdownMenu open={assignOpen} onOpenChange={changeAssignOpen}>
                  <DropdownMenuTrigger
                    title={t('assign')}
                    data-assignee
                    className={cn(
                      'hover:bg-muted data-popup-open:bg-muted -mx-1 inline-flex h-5 max-w-[10rem] shrink-0 items-center gap-0.5 rounded-md px-1 font-medium whitespace-nowrap transition-colors duration-150',
                      assignedAgentId ? 'text-foreground' : 'text-muted-foreground'
                    )}
                  >
                    <span className="min-w-0 truncate">{assignedAgentId ? assignLabel : t('unassigned')}</span>
                    <ChevronDown className="h-3 w-3 shrink-0" aria-hidden />
                  </DropdownMenuTrigger>
                  {/* Assign to: a roomy list of teammates, each with avatar, presence and last seen. */}
                  <DropdownMenuContent align="start" className="border-border bg-popover w-64 p-1.5">
                    <DropdownMenuGroup>
                    <DropdownMenuLabel className="text-muted-foreground px-2 pt-1 pb-1.5 text-xs font-semibold">
                      {t('assign')}
                    </DropdownMenuLabel>
                    {profiles.length === 0 ? (
                      <DropdownMenuItem disabled className="text-muted-foreground text-sm">
                        {t('noTeammates')}
                      </DropdownMenuItem>
                    ) : (
                      // About six people show at once; a bigger team scrolls inside the list, the heading stays put.
                      <div data-assign-list className="slim-scroll -mx-0.5 max-h-[21rem] overflow-y-auto overscroll-contain px-0.5">
                      {profiles.map((p) => {
                        const isSelected = p.user_id === assignedAgentId;
                        const presence = getPresence(p.user_id);
                        const seen = presenceLabel(presence, getRow(p.user_id)?.last_seen_at ?? null, now);
                        return (
                          <DropdownMenuItem
                            key={p.id}
                            onClick={() => handleAssignChange(p.user_id)}
                            aria-checked={isSelected}
                            className={cn('gap-2.5 rounded-lg px-2 py-1.5 text-sm', isSelected && 'bg-primary/8')}
                          >
                            <span
                              aria-hidden
                              className={cn(
                                'relative flex size-7 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold',
                                avatarTone(p.full_name || p.user_id)
                              )}
                            >
                              {initials(p.full_name || '?')}
                              <PresenceDot status={presence} className="ring-popover absolute -end-0.5 -bottom-0.5 size-2.5 ring-2" />
                            </span>
                            <span className="flex min-w-0 flex-1 flex-col leading-tight">
                              <span className={cn('truncate font-medium', isSelected && 'text-primary')}>
                                {p.full_name}
                                {p.user_id === user?.id && <span className="text-muted-foreground font-normal">{t('me')}</span>}
                              </span>
                              <span className="text-muted-foreground truncate text-[11px]">{seen}</span>
                              {/* A03: how many open chats they have. */}
                              {openCounts.textOf(p.user_id) && <span data-open-count className="text-muted-foreground truncate text-[11px]">{openCounts.textOf(p.user_id)}</span>}
                            </span>
                            {isSelected && <Check className="text-primary size-4 shrink-0" aria-hidden />}
                          </DropdownMenuItem>
                        );
                      })}
                      </div>
                    )}
                    </DropdownMenuGroup>
                    {assignedAgentId && (
                      <>
                        <DropdownMenuSeparator className="bg-border my-1" />
                        <DropdownMenuItem
                          onClick={() => handleAssignChange(null)}
                          className="text-muted-foreground gap-2.5 rounded-lg px-2 py-1.5 text-sm"
                        >
                          <span aria-hidden className="border-border flex size-7 shrink-0 items-center justify-center rounded-full border border-dashed">
                            <UserMinus className="size-3.5" />
                          </span>
                          {t('unassign')}
                        </DropdownMenuItem>
                      </>
                    )}
                  </DropdownMenuContent>
                </DropdownMenu>
              </span>
            </span>
          </div>
        </div>

        {/* The window and lead chips. A narrow pane (phones) gives them their own line under the name, so the name keeps its room. */}
        <div className="order-last flex w-full flex-wrap items-center gap-1.5 ps-[3.5rem] @[22rem]:ps-[6.125rem] empty:hidden lg:ps-[3.375rem] @md:order-none @md:w-auto @md:shrink-0 @md:flex-nowrap @md:ps-0 lg:@md:ps-0" data-thread-chips>
          {/* Time left to reply for free (WhatsApp's 24-hour window); amber in the last hour. */}
          {headerWindow && (
            <Tooltip>
            <TooltipTrigger
              delay={150}
              render={<span tabIndex={0} />}
              data-wa-window={isInstagram || isMessenger ? undefined : 'open'}
              data-messenger-window={isMessenger ? (headerWindow.humanAgent ? 'human_agent' : 'open') : undefined}
              data-instagram-window={isInstagram ? (headerWindow.humanAgent ? 'human_agent' : 'open') : undefined}
              className={cn(
                'inline-flex h-7 shrink-0 cursor-default items-center gap-1 rounded-full px-2.5 text-[12px] font-semibold tabular-nums focus-visible:outline-2',
                headerWindow.humanAgent
                  ? 'bg-violet-500/12 text-violet-700 dark:text-violet-300'
                  : headerWindow.remainingMs < 3_600_000
                  ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                  : 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
              )}
            >
              <Clock className="size-3.5" aria-hidden />
              <span>{tChannel('expiresIn', { time: windowTimeLeft(headerWindow.remainingMs) })}</span>
              <span className="sr-only">{headerWindowLabel}</span>
            </TooltipTrigger>
            {/* What the chip means: when the window closes and what happens then. */}
            <TooltipContent side="bottom" className="block max-w-64 px-3 py-2 text-start leading-snug">
              <span className="block font-semibold">{headerWindowLabel}</span>
              <span className="mt-0.5 block opacity-80">
                {tChannel(
                  headerWindow.humanAgent ? 'windowExplainHumanAgent' : isInstagram || isMessenger ? 'windowExplainInstagram' : 'windowExplainWhatsapp',
                  { at: format.dateTime(new Date(sessionNow + headerWindow.remainingMs), { weekday: 'short', hour: 'numeric', minute: '2-digit' }) }
                )}
              </span>
            </TooltipContent>
            </Tooltip>
          )}
          <HeaderLeadChip conversationId={conversation.id} refreshToken={customerMessageCount} />
          {!headerWindow && !isInstagram && !isMessenger && sessionExpired && (
            <Tooltip>
            <TooltipTrigger
              delay={150}
              render={<span tabIndex={0} />}
              data-wa-window="closed"
              className="inline-flex h-7 shrink-0 cursor-default items-center gap-1 rounded-full bg-amber-500/15 px-2.5 text-[12px] font-semibold text-amber-700 focus-visible:outline-2 dark:text-amber-300"
            >
              <Clock className="size-3.5" aria-hidden />
              <span>{tChannel('windowClosedChip')}</span>
            </TooltipTrigger>
            <TooltipContent side="bottom" className="block max-w-64 px-3 py-2 text-start leading-snug">
              <span className="block font-semibold">{tChannel('windowClosedChip')}</span>
              <span className="mt-0.5 block opacity-80">{tChannel('windowClosedExplain')}</span>
            </TooltipContent>
            </Tooltip>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1 @md:gap-1.5">
          {canCall && <CallButton key={`call-${conversation.id}`} conversationId={conversation.id} channel={conversationChannel(conversation)} contact={contact} />}
          {canSendMessages && (
            <button
              type="button"
              onClick={() => void handleResolveToggle()}
              disabled={resolvingIds.includes(conversation.id)}
              aria-label={isResolved ? t('reopen') : t('resolve')}
              title={isResolved ? t('reopen') : t('resolve')}
              className={cn(
                'inline-flex h-9 items-center justify-center gap-1.5 rounded-full px-2.5 text-[13px] font-semibold whitespace-nowrap transition-colors duration-150 disabled:opacity-60 @xl:px-3.5',
                isResolved
                  ? 'border-border text-muted-foreground hover:bg-muted border'
                  : 'bg-muted text-foreground hover:bg-muted/70'
              )}
            >
              {isResolved ? <RotateCcw className="h-4 w-4" /> : <Check className="h-4 w-4" strokeWidth={2.5} />}
              <span className="hidden @xl:inline">{isResolved ? t('reopen') : t('resolve')}</span>
            </button>
          )}

          {tasksOn && <ChatTasksChip key={conversation.id} conversationId={conversation.id} canWrite={canTask} />}

          {chatToolsOn && (
            <button
              ref={searchButtonRef}
              type="button"
              onClick={() => (searchOpen ? closeSearch() : setSearchOpen(true))}
              aria-expanded={searchOpen}
              aria-label={tTools('search.open')}
              title={tTools('search.open')}
              data-thread-search
              className={cn(
                'hover:bg-muted hover:text-foreground hidden size-9 items-center justify-center rounded-lg transition-colors duration-150 @xl:inline-flex',
                searchOpen ? 'bg-muted text-foreground' : 'text-muted-foreground'
              )}
            >
              <Search className="h-4 w-4" aria-hidden />
            </button>
          )}

          {/* Contact details panel (on small screens tap the contact's name instead). */}
          {onToggleContactPanel && (
            <button
              type="button"
              onClick={onToggleContactPanel}
              aria-pressed={contactPanelOpen}
              aria-label={tSidebar('contactDetails')}
              title={contactPanelOpen ? t('hideContact') : t('showContact')}
              data-thread-panel
              className={cn(
                'hover:bg-muted hover:text-foreground hidden size-9 items-center justify-center rounded-lg transition-colors duration-150 @md:inline-flex',
                contactPanelOpen ? 'bg-muted text-foreground' : 'text-muted-foreground'
              )}
            >
              <PanelRight className="h-[18px] w-[18px] rtl:-scale-x-100" />
            </button>
          )}

          {/* Everything else, in one menu: label, mark unread, remind, pause automation, status, view options. */}
          <DropdownMenu>
            <DropdownMenuTrigger
              ref={moreRef}
              aria-label={t('moreActions')}
              title={t('moreActions')}
              data-thread-more
              className={cn(
                'hover:bg-muted hover:text-foreground inline-flex size-9 items-center justify-center rounded-lg transition-colors duration-150',
                notesOpen ? 'text-primary' : 'text-muted-foreground'
              )}
            >
              <MoreHorizontal className="h-4 w-4" />
            </DropdownMenuTrigger>
            {/* Quick actions as tiles, then Label, what the thread shows, the contact, and Block last.
                Resolve and Assign sit in the header; the chat updates live, so there is no Refresh. */}
            <DropdownMenuContent
              align="end"
              finalFocus={chatToolsOn ? () => {
                const keep = menuOpensTool.current;
                menuOpensTool.current = false;
                // A function always gets its way, so someone already typing elsewhere (a note) must be left alone here.
                const at = document.activeElement;
                return !keep && (!at || at === document.body || !!at.closest('[role=menu]'));
              } : undefined}
              className="border-border bg-popover w-max min-w-64 max-w-72 p-1.5 slim-scroll [&_[role=menuitem]]:min-h-8 [&_[role=menuitem]]:gap-2.5 [&_[role=menuitem]]:font-medium [&_[role=separator]]:my-1"
            >
              {(folders || canSendMessages) && (
                <div className="grid grid-cols-[repeat(4,auto)] gap-x-1 pb-0.5">
                  {folders && (
                    <DropdownMenuItem
                      onClick={() => void toggleFavourite()}
                      aria-label={isFavourite ? tFavourites('remove') : tFavourites('add')}
                      title={isFavourite ? tFavourites('remove') : tFavourites('add')}
                      data-thread-favourite
                      className="min-w-0 flex-col justify-start gap-1! px-0! py-1.5 text-[11px] font-medium!"
                    >
                      <PanelIcon icon={Star} tone="amber" className={cn('size-8 rounded-lg', isFavourite && '[&_svg]:fill-current')} />
                      <span className={TILE_LABEL}>{t('tileFavourite')}</span>
                    </DropdownMenuItem>
                  )}
                  {canSendMessages && (
                    <DropdownMenuItem
                      onClick={() => void handleMarkUnread()}
                      disabled={busyAction}
                      aria-label={t('markUnread')}
                      title={t('markUnread')}
                      className="min-w-0 flex-col justify-start gap-1! px-0! py-1.5 text-[11px] font-medium!"
                    >
                      <PanelIcon icon={Mail} tone="blue" className="size-8 rounded-lg" />
                      <span className={TILE_LABEL}>{t('tileUnread')}</span>
                    </DropdownMenuItem>
                  )}
                  {canSendMessages && (
                    <DropdownMenuItem
                      onClick={() => { setRemindMessage(null); setReminderOpen(true); }}
                      aria-label={tReminders('add')}
                      title={tReminders('add')}
                      data-thread-remind
                      className="min-w-0 flex-col justify-start gap-1! px-0! py-1.5 text-[11px] font-medium!"
                    >
                      <PanelIcon icon={Bell} tone="violet" className="size-8 rounded-lg" />
                      <span className={TILE_LABEL}>{t('tileRemind')}</span>
                    </DropdownMenuItem>
                  )}
                  {canSendMessages && hasAutomation && (
                    <DropdownMenuItem
                      onClick={() => void setAutomation(!automationPaused)}
                      disabled={busyAction}
                      aria-label={automationPaused ? t('resumeAutomation') : t('pauseAutomation')}
                      title={automationPaused ? t('resumeAutomation') : t('pauseAutomation')}
                      className="min-w-0 flex-col justify-start gap-1! px-0! py-1.5 text-[11px] font-medium!"
                    >
                      <PanelIcon icon={automationPaused ? PlayCircle : PauseCircle} tone="orange" className="size-8 rounded-lg" />
                      <span className={TILE_LABEL}>{automationPaused ? t('tileResume') : t('tilePause')}</span>
                    </DropdownMenuItem>
                  )}
                </div>
              )}
              {canSendMessages && folders && folders.labels.length > 0 && (
                <>
                  <DropdownMenuSeparator className="bg-border" />
                  <DropdownMenuSub>
                    <DropdownMenuSubTrigger className="text-sm" data-thread-label>
                      <PanelIcon icon={TagIcon} tone="amber" />
                      <span className="flex-1">{t('label')}</span>
                      {(conversationLabels?.size ?? 0) > 0 && (
                        <span className="text-muted-foreground text-xs tabular-nums">{conversationLabels?.size}</span>
                      )}
                    </DropdownMenuSubTrigger>
                    <DropdownMenuSubContent className="border-border bg-popover max-h-72 min-w-44 overflow-y-auto slim-scroll">
                      {folders.labels.map((label) => {
                        const on = conversationLabels?.has(label.id) ?? false;
                        return (
                          <DropdownMenuItem key={label.id} onClick={() => void toggleLabel(label.id, !on)} className="gap-2 text-sm">
                            <LabelDot color={label.color} />
                            <span className="flex-1 truncate"><Bdi>{label.name}</Bdi></span>
                            <Check className={cn('size-3.5', on ? 'text-primary' : 'invisible')} />
                          </DropdownMenuItem>
                        );
                      })}
                    </DropdownMenuSubContent>
                  </DropdownMenuSub>
                </>
              )}
              {chatToolsOn && (
                <>
                  <DropdownMenuSeparator className="bg-border" />
                  <DropdownMenuItem onClick={() => { menuOpensTool.current = true; setSearchOpen(true); }} className="text-sm" data-thread-tool="search">
                    <PanelIcon icon={Search} tone="blue" />
                    {tTools('search.open')}
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => openToolPanel('starred')} className="text-sm" data-thread-tool="starred">
                    <PanelIcon icon={Star} tone="amber" />
                    {tTools('starred')}
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => openToolPanel('files')} className="text-sm" data-thread-tool="files">
                    <PanelIcon icon={FolderOpen} tone="green" />
                    {tTools('files.title')}
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => void copyLink()} className="text-sm" data-thread-tool="link">
                    <PanelIcon icon={Link2} tone="slate" />
                    {tTools('copyLink')}
                  </DropdownMenuItem>
                  {onOwnAction && (
                    <>
                      <DropdownMenuItem onClick={() => onOwnAction('unread-for-me')} className="text-sm" data-thread-tool="unread-for-me">
                        <PanelIcon icon={Mail} tone="blue" />
                        {tTools('list.unreadForMe')}
                      </DropdownMenuItem>
                      <DropdownMenuItem onClick={() => onOwnAction(muted ? 'unmute' : 'mute')} className="text-sm" data-thread-tool="mute">
                        <PanelIcon icon={muted ? Bell : BellOff} tone="violet" />
                        {tTools(muted ? 'list.unmute' : 'list.mute')}
                      </DropdownMenuItem>
                    </>
                  )}
                </>
              )}
              <TranslateChatItem translations={translations} />
              <DropdownMenuSeparator className="bg-border" />
              <DropdownMenuGroup>
                <DropdownMenuLabel className="px-2 pt-1 pb-0.5 text-xs font-semibold">{t('menuView')}</DropdownMenuLabel>
                <DropdownMenuItem onClick={toggleHideSystem} className="text-sm" data-thread-system-toggle>
                  <PanelIcon icon={hideSystem ? Eye : EyeOff} tone="slate" />
                  {hideSystem ? t('showSystemEvents') : t('hideSystemEvents')}
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => { setToolPanel(null); setNotesOpen((open) => !open); }} className="text-sm">
                  <PanelIcon icon={StickyNote} tone="amber" />
                  {notesOpen ? t('hideNotes') : t('showNotes')}
                </DropdownMenuItem>
                {features?.filters_v2 && (
                  <DropdownMenuItem onClick={notesOnly.toggle} className="text-sm" data-thread-notes-only>
                    <PanelIcon icon={StickyNote} tone="amber" />
                    {showNotesOnly ? t('notesOnlyOff') : t('notesOnlyOn')}
                  </DropdownMenuItem>
                )}
              </DropdownMenuGroup>
              <DropdownMenuSeparator className="bg-border" />
              <DropdownMenuGroup>
                <DropdownMenuLabel className="px-2 pt-1 pb-0.5 text-xs font-semibold">{t('menuContact')}</DropdownMenuLabel>
                <DropdownMenuItem onClick={() => router.push(`/contacts?contact=${encodeURIComponent(contact.id)}`)} className="text-sm">
                  <PanelIcon icon={UserRound} tone="blue" />
                  {tSidebar('viewContact')}
                </DropdownMenuItem>
                {canSendMessages && (
                  <DropdownMenuItem onClick={() => void handleExport()} disabled={busyAction} className="text-sm">
                    <PanelIcon icon={Download} tone="green" />
                    {t('exportChat')}
                  </DropdownMenuItem>
                )}
              </DropdownMenuGroup>
              <ThreadSpamItems spam={spam} canMark={canSendMessages} isAdmin={isAdmin} />
              {canSendMessages && (
                <>
                  <DropdownMenuSeparator className="bg-border" />
                  {contactBlocked ? (
                    <DropdownMenuItem onClick={() => void setBlocked(false)} disabled={busyAction} className="text-sm">
                      <PanelIcon icon={Ban} tone="slate" />
                      {t('unblockContact')}
                    </DropdownMenuItem>
                  ) : (
                    <DropdownMenuItem onClick={() => setBlockOpen(true)} className="text-destructive text-sm">
                      <span aria-hidden className="bg-destructive/10 text-destructive flex size-6 shrink-0 items-center justify-center rounded-md">
                        <Ban className="size-3.5" />
                      </span>
                      {t('blockContact')}
                    </DropdownMenuItem>
                  )}
                </>
              )}
              {/* `access`: a member with a custom role, who never gets these. */}
              {workspaceChannels?.chatDelete && isAdmin && !access && <ChatDeleteItems onAsk={setChatDeleteAsked} />}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      {chatToolsOn && searchOpen && (
        <ChatSearchBar key={`search-${conversation.id}`} conversationId={conversation.id} onJump={jumpInChat} onClose={closeSearch} />
      )}

      {/* Banners at the top of the chat: blocked, the follow-up reminder, automation paused. */}
      <div className="flex shrink-0 flex-col" data-thread-banners data-support-area="inbox.thread.banners">
        {contactBlocked && (
          <div role="status" data-blocked-banner className="border-border flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1.5 border-b bg-red-500/5 px-3 py-2 text-[13px] @md:px-4">
            <Ban className="h-4 w-4 shrink-0 text-red-600 dark:text-red-400" aria-hidden />
            <span className="min-w-0 flex-1 basis-40">
              <strong className="text-foreground font-semibold" title={t('blockedBannerHint')}>{t('blockedBanner')}</strong>
            </span>
            {canSendMessages && (
              <Button type="button" variant="outline" size="sm" className="h-7 shrink-0 px-2.5 text-xs" disabled={busyAction} onClick={() => void setBlocked(false)}>
                {t('unblock')}
              </Button>
            )}
          </div>
        )}
        <SpamBanner spam={spam} canMark={canSendMessages} name={displayName} />
        <ReminderBanner conversationId={conversation.id} readOnly={!canSendMessages} onEmailAvailable={setReminderEmail} />
        {banner}
        {automationPaused && hasAutomation && (
          <div role="status" data-automation-banner data-phone-app-pause={phoneAppPaused ? '' : undefined} className="border-border bg-muted/50 flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1.5 border-b px-3 py-2 text-[13px] @md:px-4">
            <PauseCircle className="text-primary h-4 w-4 shrink-0" aria-hidden />
            <span className="min-w-0 flex-1 basis-40">
              <strong className="text-foreground font-semibold" title={phoneAppPaused ? t('phoneAppPausedHint') : t('automationPausedHint')}>
                {phoneAppPaused ? t('phoneAppPausedBanner') : t('automationPausedBanner')}
              </strong>
              {automationResumesAt && (
                <span className="text-muted-foreground">
                  {' '}
                  {t('automationResumesAt', { time: format.dateTime(new Date(automationResumesAt), { dateStyle: 'medium', timeStyle: 'short' }) })}
                </span>
              )}
            </span>
            {canSendMessages && (
              <div className="flex shrink-0 items-center gap-1.5">
                {/* Resume later: the pause ends by itself after the chosen time (WhatsApp and Instagram alike). */}
                <DropdownMenu>
                  <DropdownMenuTrigger
                    disabled={busyAction}
                    data-resume-later
                    className="border-border hover:bg-muted data-popup-open:bg-muted inline-flex h-7 items-center gap-1 rounded-md border px-2.5 text-xs font-medium transition-colors duration-150"
                  >
                    {t('resumeLater')}
                    <ChevronDown className="h-3 w-3 shrink-0" aria-hidden />
                  </DropdownMenuTrigger>
                  {/* The same layout as the panel's Automation menu: a heading, the lengths as a
                      two-column grid of tiles with "Until I resume" across the bottom, then settings. */}
                  <DropdownMenuContent align="end" className="w-64 p-1.5">
                    <p className="text-muted-foreground flex items-center gap-1.5 px-1.5 pt-0.5 pb-2 text-xs font-semibold">
                      <Clock className="size-3.5" aria-hidden />
                      {t('resumeLaterLabel')}
                    </p>
                    <DropdownMenuGroup className="grid grid-cols-2 gap-1">
                      {PAUSE_MINUTES_CHOICES.map((minutes) => (
                        <DropdownMenuItem
                          key={String(minutes)}
                          onClick={() => void setAutomation(true, minutes)}
                          className={cn(
                            'bg-muted/60 hover:bg-muted min-h-8 justify-center rounded-lg px-2 text-[13px] font-medium tabular-nums',
                            minutes === null && 'col-span-2'
                          )}
                        >
                          {tPause(`choices.${minutes === null ? 'forever' : String(minutes)}`)}
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuGroup>
                    <DropdownMenuSeparator className="my-1.5" />
                    <DropdownMenuItem className="text-[12.5px]" onClick={() => router.push('/settings?tab=inbox#automation-pause')}>
                      <Settings2 aria-hidden />
                      {t('resumeDefaultSetting')}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
                <Button type="button" variant="outline" size="sm" className="h-7 shrink-0 px-2.5 text-xs" disabled={busyAction} onClick={() => void setAutomation(false)}>
                  {tPause('resume')}
                </Button>
              </div>
            )}
          </div>
        )}
      </div>

      <div className="flex min-h-0 flex-1">
      <div
        className={cn(
          'min-w-0 flex-1 flex-col',
          notesOpen || (chatToolsOn && toolPanel) ? 'hidden sm:flex' : 'flex'
        )}
      >
      {/* A message far back: its older pages are still loading. */}
      {linksOn && jumpPendingId && !loading && loadFailedFor !== conversationId && !messagesById.has(jumpPendingId) && (
        <div className="relative z-10 h-0">
          <div role="status" data-jump-pending className="border-border bg-popover text-popover-foreground absolute inset-x-0 top-2 mx-auto flex w-fit max-w-[90%] items-center gap-2 rounded-full border ps-3 text-xs shadow-md">
            <Loader2 className="text-primary size-3.5 shrink-0 animate-spin" aria-hidden />
            <span className="min-w-0 truncate">{tTools('finding')}</span>
            <button type="button" onClick={cancelJump} className="text-primary hover:bg-muted rounded-full px-3 py-1.5 font-medium focus-visible:outline-2 pointer-coarse:min-h-11">
              {tTools('stop')}
            </button>
          </div>
        </div>
      )}
      {showNotesOnly && <NotesOnlyBar onShowAll={notesOnly.showAll} />}
      {/* Messages Area */}
      <div
        ref={scrollRef}
        onScroll={(e) => {
          followBottomRef.current = isNearBottom(e.currentTarget);
        }}
        onKeyDown={selected ? (e) => {
          if (e.key === 'Escape') endForward();
        } : undefined}
        className="studio-messages flex-1 overflow-y-auto px-3 py-5 @2xl:px-6"
        data-support-area="inbox.thread.messages"
      >
        {loading ? (
          <ThreadSkeleton />
        ) : loadFailedFor === conversationId ? (
          <InlineError message={t('loadFailed')} onRetry={() => setRetryToken((n) => n + 1)} />
        ) : messages.length === 0 && !showNotesOnly ? (
          <div className="flex flex-col items-center justify-center py-12">
            <p className="text-muted-foreground text-sm">
              {t('noMessagesYet')}
            </p>
            {!isMessenger && (
              <p className="text-muted-foreground text-xs">
                {t('sendTemplateHint')}
              </p>
            )}
          </div>
        ) : (
          <div className="space-y-4">
            {!showNotesOnly && history?.conversationId === conversationId &&
              history?.hasOlder && (
                <button
                  type="button"
                  onClick={() => void loadOlder()}
                  disabled={loadingOlder}
                  className="text-primary hover:bg-muted mx-auto block rounded-full px-3 py-1.5 text-xs font-medium transition-colors duration-150 disabled:opacity-50"
                >
                  {t(loadingOlder ? 'loadingOlder' : 'loadOlder')}
                </button>
              )}
            <VoiceTranscriptsProvider value={transcripts}>
            <TranslationsProvider value={translations}>
            {messageGroups.map((group) => (
              <div key={group.date}>
                {/* Date separator */}
                <div className="mt-2 mb-3 flex items-center justify-center">
                  <span className="studio-date text-muted-foreground text-xs font-medium">
                    {formatDateSeparator(group.date, t, workspaceZone, locale)}
                  </span>
                </div>
                {/* Messages */}
                <div className="space-y-2">
                  {group.items.map((item, index) => {
                    if (item.kind === 'event') {
                      // A thin centred grey line: who assigned, resolved or reopened, and when.
                      return (
                        <div key={`event-${item.event.id}`} data-system-event={item.event.kind} className="flex items-center gap-2 py-0.5">
                          <span aria-hidden className="bg-border h-px flex-1" />
                          <span className="text-muted-foreground max-w-[75%] truncate text-center text-[11px]">
                            {handlingSentence(item.event, tHistory)} · {format.dateTime(new Date(item.event.at), { timeStyle: 'short' })}
                          </span>
                          <span aria-hidden className="bg-border h-px flex-1" />
                        </div>
                      );
                    }
                    if (item.kind === 'call') return <CallLine key={`call-${item.call.id}`} call={item.call} />;
                    if (item.kind === 'call_permission') return <CallPermissionLine key={`call-permission-${item.event.id}`} event={item.event} />;
                    if (item.kind === 'note') {
                      const note = item.note;
                      return (
                        <InlineNote
                          key={`note-${note.id}`}
                          note={note}
                          authorName={note.author_id === user?.id ? t('you') : memberNames.get(note.author_id) || t('senderFormerMember')}
                          memberNames={noteMembers.map((m) => m.name).filter(Boolean)}
                          canDelete={canSendMessages && (note.author_id === user?.id || isAdmin)}
                          onDelete={() => void threadNotes.remove(note.id)}
                        />
                      );
                    }
                    const msg = item.message;
                    // Named once per run of messages from the same sender.
                    const label = senderLabel(msg);
                    const before = index > 0 ? group.items[index - 1] : null;
                    const previous = before?.kind === 'message' ? before.message : null;
                    const stepIn = steppedIn.get(msg.id);
                    const showSender = label !== null && (!!stepIn || !previous || senderLabel(previous) !== label);
                    const parent = msg.reply_to_message_id
                      ? messagesById.get(msg.reply_to_message_id)
                      : null;
                    const reply = parent
                      ? {
                          authorLabel:
                            parent.sender_type === 'agent' ||
                            parent.sender_type === 'bot'
                              ? t('me')
                              : safeName(contact?.name) || contact?.phone || nameless || t('unknown'),
                          preview: buildReplyPreview(parent, tQuote, extrasOn),
                        }
                      : null;
                    const msgReactions = reactionsByMessageId.get(msg.id);
                    // Toggle is computed at the call site — `msgReactions`
                    // and `user?.id` are already in scope, no extra hook.
                    const handlePillToggle = (emoji: string) => {
                      const own = msgReactions?.find(
                        (r) =>
                          r.actor_type === 'agent' && r.actor_id === user?.id
                      );
                      // Instagram takes only the heart: a pill tap toggles our heart.
                      const next = isInstagram
                        ? (own ? '' : INSTAGRAM_REACTION)
                        : own?.emoji === emoji ? '' : emoji;
                      void postReaction(msg.id, next);
                    };
                    // v2.4-j: only owners and admins keep a hidden message, collapsed until they show it.
                    const hidden = isHiddenMessage(msg);
                    if (hidden && !isAdmin) return null;
                    const shown = !hidden || revealed.has(msg.id);
                    const hiddenRow = hidden ? (
                      <HiddenMessageRow
                        hiddenByName={msg.hidden_by === user?.id ? t('you') : (msg.hidden_by && memberNames.get(msg.hidden_by)) || t('senderFormerMember')}
                        hiddenAt={msg.hidden_at as string}
                        revealed={shown}
                        onToggle={() => setRevealed((prev) => {
                          const next = new Set(prev);
                          if (next.has(msg.id)) next.delete(msg.id); else next.add(msg.id);
                          return next;
                        })}
                        onUnhide={hideOn ? () => void changeHidden(msg, false) : undefined}
                      />
                    ) : null;
                    if (!shown) return (
                      <div key={msg.id} {...{ [MESSAGE_ID_ATTRIBUTE]: msg.id }}>{hiddenRow}</div>
                    );
                    return (
                      <div
                        key={msg.id}
                        {...{ [MESSAGE_ID_ATTRIBUTE]: msg.id }}
                      >
                      {/* Team-only: someone replied in a chat a teammate is handling. */}
                      {stepIn && (
                        <div data-stepped-in className="my-1.5 flex items-center gap-2">
                          <span aria-hidden className="h-px flex-1 bg-amber-300/60 dark:bg-amber-500/30" />
                          <span className="inline-flex max-w-[80%] items-center gap-1.5 truncate rounded-full bg-amber-50 px-2.5 py-0.5 text-[11px] font-medium text-amber-800 ring-1 ring-amber-200 dark:bg-amber-500/10 dark:text-amber-300 dark:ring-amber-500/30">
                            <Hand className="size-3 shrink-0" aria-hidden />
                            <span className="truncate">
                              {t('steppedIn', {
                                by: msg.sender_id === user?.id ? t('you') : (label ?? t('senderTeam')),
                                owner: memberNames.get(stepIn.ownerId) || stepIn.ownerName || t('senderFormerMember'),
                              })}
                            </span>
                          </span>
                          <span aria-hidden className="h-px flex-1 bg-amber-300/60 dark:bg-amber-500/30" />
                        </div>
                      )}
                      {hiddenRow}
                      {showSender && (
                        <p className="studio-sender text-muted-foreground mb-0.5 truncate pe-2 text-end text-[11px] font-medium" data-sender={msg.sender_id ?? msg.sender_type}>
                          {label}
                        </p>
                      )}
                      {/* React (Instagram: the heart only), reply and copy on both channels. */}
                      <MessageActions
                        message={msg}
                        onReply={contactBlocked || isWebchat || (isMessenger && messengerCan !== 'open') ? undefined : () => handleStartReply(msg)}
                        onReact={isWebchat || isMessenger ? undefined : (emoji) => {
                          if (emoji) void postReaction(msg.id, emoji);
                        }}
                        emojis={isInstagram ? INSTAGRAM_EMOJIS : undefined}
                        onCreateTask={tasksOn && canTask && !msg.id.startsWith('temp-') ? () => setTaskFor(msg.id) : undefined}
                        onCreateTicket={ticketsOn && canTask && !msg.id.startsWith('temp-') ? () => setTicketFor(msg.id) : undefined}
                        onHide={hideOn && canSendMessages && !msg.id.startsWith('temp-') && !hidden ? () => setHideFor(msg) : undefined}
                        tools={(chatToolsOn || forwardOn || scheduleTools) && !isTempMessage(msg) ? {
                          star: chatToolsOn && !hidden ? { on: stars.ids.has(msg.id), onToggle: () => (stars.ids.has(msg.id) ? stars.unstar(msg.id) : stars.star(msg)) } : undefined,
                          onCopyLink: chatToolsOn ? () => void copyLink(msg.id) : undefined,
                          onForward: forwardOn && !forwardRefusal(msg, extrasOn) ? () => startForward(msg) : undefined,
                          onRemind: scheduleTools && canSendMessages && !hidden ? () => { setRemindMessage(msg.id); setReminderOpen(true); } : undefined,
                        } : undefined}
                        selection={selected ? {
                          checked: selected.has(msg.id),
                          label: tTools('forward.select', { text: buildReplyPreview(msg, tQuote, extrasOn).slice(0, 80) }),
                          refusal: refusalOf(msg),
                          full: selected.size >= MAX_FORWARD_MESSAGES,
                          onToggle: () => toggleSelected(msg.id),
                        } : undefined}
                      >
                        {isInstagram ? (
                          <MessageBubble
                            message={msg}
                            reply={reply}
                            reactions={msgReactions}
                            currentUserId={user?.id}
                            onToggleReaction={handlePillToggle}
                            onOpenMedia={handleMediaChange}
                            channel={threadChannel}
                            receipt={msg.id === lastOutgoingId}
                            starred={stars.ids.has(msg.id)}
                            retry={retryMap?.get(msg.id) ?? (msg.message_id ? retryMap?.get(msg.message_id) : undefined)}
                            wrapped
                          />
                        ) : (
                          <MessageBubble
                            message={msg}
                            template={matchMessageTemplate(msg, templates)}
                            retry={retryMap?.get(msg.id) ?? (msg.message_id ? retryMap?.get(msg.message_id) : undefined)}
                            reply={reply}
                            reactions={msgReactions}
                            currentUserId={user?.id}
                            onToggleReaction={handlePillToggle}
                            onOpenMedia={handleMediaChange}
                            channel={threadChannel}
                            starred={stars.ids.has(msg.id)}
                            extras={extrasOn}
                            showSentAs={workspaceChannels?.teamTools === true}
                            onSendTemplate={canSendMessages && !contactBlocked ? handleOpenTemplates : undefined}
                            onRetry={canSendMessages && !contactBlocked ? handleRetry : undefined}
                            resent={msg.status === 'failed' && hasNewerCopy(msg, messages, threadChannel)}
                          />
                        )}
                      </MessageActions>
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
            </TranslationsProvider>
            </VoiceTranscriptsProvider>
          </div>
        )}
      </div>

      {/* A01: choosing messages to forward. */}
      {selected && (
        <div
          ref={selectBarRef}
          role="toolbar"
          tabIndex={-1}
          aria-label={tTools('forward.title')}
          data-forward-bar
          onKeyDown={(event) => {
            if (event.key === 'Escape') endForward();
          }}
          className="border-border bg-card flex shrink-0 items-center gap-2 border-t px-3 py-2 outline-none @md:px-4"
        >
          <span role="status" className="min-w-0 flex-1 truncate text-[13px] font-medium tabular-nums">
            {tTools('forward.selected', { count: chosenMessages.length, max: MAX_FORWARD_MESSAGES })}
          </span>
          <Button type="button" variant="outline" size="sm" onClick={endForward}>{t('cancel')}</Button>
          <Button type="button" size="sm" disabled={chosenMessages.length === 0} onClick={() => onForward?.(chosenMessages, endForward)}>
            {tTools('forward.action')}
          </Button>
        </div>
      )}

      {/* An opted-out customer: say what is still allowed before anyone types. */}
      {!isInstagram && !isWebchat && !isMessenger && <OptedOutBanner contact={contact} />}

      {/* Khaga's summary of this chat, asked for from the contact panel: full width, above the composer. */}
      {!isMessenger && <AiSummaryDock conversationId={conversation.id} onAddNote={canSendMessages ? threadNotes.add : undefined} />}
      {collision && <CollisionBanner others={collision.others} />}

      {/* Composer (a blocked contact gets none: the banner above offers Unblock). */}
      {!contactBlocked && <MessageComposer
        // A new composer for each chat: its text, attached file, recording and windows belong to one customer.
        key={conversation.id}
        conversationId={conversation.id}
        collision={composerCollision}
        // AI auto-reply as a toolbar tool: its status, and take over / resume. Nothing without auto-reply.
        aiControl={(tools) => <AiThreadBanner
            variant="chip"
            tools={tools}
            canSummarize={canSendMessages && !isMessenger && (assist?.summary.ok ?? false)}
            conversationId={conversation.id}
            disabled={conversation.ai_autoreply_disabled ?? false}
            channel={conversation.channel}
            messengerPageId={conversation.messenger_page_id}
            handoffSummary={conversation.ai_handoff_summary}
            assignedAgentId={assignedAgentId}
            currentUserId={user?.id}
            onChange={(patch) => {
              if ('assigned_agent_id' in patch) {
                onAssignChange(conversation.id, patch.assigned_agent_id ?? null);
              }
            }}
          />}
        sessionExpired={sessionExpired}
        composerTools={workspaceChannels?.composerTools === true}
        onSend={handleSend}
        onSendMedia={handleSendMedia}
        onSendInteractive={handleSendInteractive}
        onOpenTemplates={handleOpenTemplates}
        replyTo={replyTo}
        onClearReply={() => setReplyTo(null)}
        channel={threadChannel}
        lastCustomerAt={lastCustomerAt}
        now={sessionNow}
        humanAgentEnabled={humanAgent}
        messengerReply={messengerCan}
        assistSuggest={canSendMessages && (assist?.suggest.ok ?? false)}
        onAddNote={threadNotes.add}
        onSendLocation={isInstagram || isWebchat || isMessenger ? undefined : (location, replyToId) => void handleSendLocation(location, replyToId)}
        customerName={customerName.data?.sent_name ?? null}
        onSendContacts={extrasOn ? (payload, replyToId) => void handleSendContacts(payload, replyToId) : undefined}
        customerTyping={workspaceChannels?.customerTyping === true && !isWebchat && !isMessenger}
        remindersInBanner
        scheduleTools={scheduleTools}
        contact={contact}
        typedTexts={typedTexts}
        actionsRef={composerActions}
        onReplyMode={giveBack}
        onLeave={keepRefused}
      />}
      </div>
      {notesOpen && (
        <aside
          aria-label={t('notes')}
          className="border-border bg-card w-full min-w-0 overflow-y-auto border-s p-4 sm:w-[300px] sm:shrink-0"
          data-support-area="inbox.thread.notes"
        >
          <NotesPanel
            key={conversation.id}
            conversationId={conversation.id}
            canWrite={canSendMessages}
            members={noteMembers}
            revision={notesRevision}
            onClose={() => setNotesOpen(false)}
          />
        </aside>
      )}
      {chatToolsOn && toolPanel === 'starred' && (
        <StarredPanel
          rows={stars.rows}
          status={stars.status}
          contactLabel={contactDisplayName}
          onRetry={stars.reload}
          onOpen={jumpInChat}
          onUnstar={stars.unstar}
          onClose={closeToolPanel}
        />
      )}
      {chatToolsOn && toolPanel === 'files' && (
        <FilesPanel key={`files-${conversation.id}`} conversationId={conversation.id} revision={goneRevision} contactLabel={contactDisplayName} onShowInChat={jumpInChat} onClose={closeToolPanel} />
      )}
      </div>

      <TemplatePicker
        key={conversation.id}
        open={templateModalOpen}
        onOpenChange={setTemplateModalOpen}
        onSelect={handleSendTemplate}
      />
      {isInstagram && (
        <InstagramTemplatePicker
          open={igTemplatesOpen}
          onOpenChange={setIgTemplatesOpen}
          onSend={(template) => void handleSendIgTemplate(template)}
          canEdit={canSendMessages}
        />
      )}

      {/* Full-size viewer for the thread's images/videos. Renders nothing
          until a bubble opens it. */}
      <MediaLightbox
        items={mediaGallery}
        activeId={mediaMessageId}
        onActiveIdChange={handleMediaChange}
        contactLabel={contactDisplayName}
      />
      {taskFor && (
        <TaskDialog task={null} link={{ message_id: taskFor }} onClose={() => setTaskFor(null)} onSaved={() => toast.success(tTasks('created'))} />
      )}
      {ticketFor && (
        <TicketDialog ticket={null} link={{ message_id: ticketFor }} onClose={() => setTicketFor(null)} onSaved={() => toast.success(tTickets('created'))} />
      )}
      <ReminderDialog conversationId={conversation.id} open={reminderOpen} onOpenChange={setReminderOpen} messageId={remindMessage} emailAvailable={reminderEmail} />
      {exportOpen && <ChatExportDialog key={`export-${conversation.id}`} conversationId={conversation.id} open onOpenChange={setExportOpen} />}
      <ConfirmDialog
        open={hideFor !== null}
        onOpenChange={(open) => { if (!open) setHideFor(null); }}
        title={tHidden('confirmTitle')}
        body={tHidden('confirmBody')}
        confirmLabel={tHidden('confirm')}
        destructive
        onConfirm={async () => {
          const target = hideFor;
          setHideFor(null);
          if (target) await changeHidden(target, true);
        }}
      />
      <ChatDeleteDialog conversationId={conversation.id} action={chatDeleteAsked} onClose={() => setChatDeleteAsked(null)} />
      <ConfirmDialog open={blockOpen} onOpenChange={setBlockOpen} destructive title={t('blockTitle', { name: displayName })}
        body={t('blockBody')} confirmLabel={t('blockConfirm')} onConfirm={() => setBlocked(true)} />
    </div>
    </WhatsAppFormatting>
  );
}

/** How the customer is written without a name: on Messenger only a phone number, never a WhatsApp name or id. */
const handleOn = (channel: ConversationChannel, contact: Contact): string =>
  channel === 'messenger' ? contact.phone?.trim() ?? '' : contactHandle(contact);

const INSTAGRAM_EMOJIS = [INSTAGRAM_REACTION] as const;

/**
 * An Instagram send whose provider outcome is uncertain (409
 * delivery_uncertain): the bubble becomes the stored 'unknown' row, never
 * 'failed', so nobody resends blindly. Null for every other error.
 */
function uncertainSendUpdate(response: unknown): Partial<Message> | null {
  const body = response as { error?: unknown; message_id?: unknown } | null;
  if (body?.error !== 'delivery_uncertain') return null;
  return typeof body.message_id === 'string' && body.message_id
    ? { status: 'unknown', id: body.message_id }
    : { status: 'unknown' };
}

// The thread's shape while its messages load: bubbles on both sides, not a spinner.
const THREAD_SKELETON: ReadonlyArray<{ mine: boolean; width: string; tall?: boolean }> = [
  { mine: false, width: 'w-48' },
  { mine: false, width: 'w-64', tall: true },
  { mine: true, width: 'w-56' },
  { mine: false, width: 'w-40' },
  { mine: true, width: 'w-72', tall: true },
  { mine: true, width: 'w-32' },
];

function ThreadSkeleton() {
  const t = useTranslations('UiPrimitives');
  return (
    <div role="status" aria-label={t('loading')} data-thread-skeleton className="space-y-4">
      {THREAD_SKELETON.map((bubble, index) => (
        <div key={index} className={cn('flex', bubble.mine ? 'justify-end' : 'justify-start')}>
          <div
            className={cn(
              'bg-muted max-w-[85%] animate-pulse rounded-2xl motion-reduce:animate-none',
              bubble.width,
              bubble.tall ? 'h-16' : 'h-10',
              bubble.mine && 'bg-primary/10'
            )}
          />
        </div>
      ))}
    </div>
  );
}

/** The bubble of a refused send: uncertain, or failed with the reason the route gave (v1.3-l). */
export function failedSendUpdate(response: unknown, status: number, channel: ConversationChannel = 'whatsapp'): Partial<Message> {
  const uncertain = uncertainSendUpdate(response);
  const failure = channel === 'messenger' && !uncertain ? messengerSendFailure(response, status) : null;
  if (failure) {
    // The same place as in the stored row, which the answer names when there is one.
    const id = (response as { message_id?: unknown }).message_id;
    return { status: 'failed', interactive_payload: { messenger: { failure } } as unknown as Message['interactive_payload'],
      ...(typeof id === 'string' && id ? { id } : {}) };
  }
  return uncertain ?? { status: 'failed', ...sendFailureFields(response, status) };
}
