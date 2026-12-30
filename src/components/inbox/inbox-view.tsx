'use client';

// The inbox (Stage 1 channel separation): one channel's inbox at
// /whatsapp/inbox or /instagram/inbox, or every channel at /inbox (the All
// view, while both channels are enabled). A channel inbox loads only its
// channel's conversations; realtime stays one subscription, filtered here by
// channel. Each channel's connection banners show only in its own inbox.
import { Suspense, useState, useCallback, useEffect, useRef, useMemo } from 'react';
import { useMatchMedia } from '@/hooks/use-match-media';
import { useRouter, useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { createClient } from '@/lib/data/client';
import { ChannelStatusBanner } from '@/components/channels/channel-gate';
import { useWorkspaceChannels } from '@/hooks/use-workspace-channels';
import { channelSettingsPath } from '@/lib/channels/routes';
import {
  allViewInUse,
  conversationChannelOf,
  channelStatusBanners,
  conversationInboxPath,
  inboxPath,
  inScope,
  type InboxScope,
} from '@/lib/inbox/inbox-scope';
import {
  CONVERSATION_SELECT,
  normalizeConversation,
  upsertListRows,
  type ListOrder,
} from '@/lib/inbox/conversations';
import { fetchListMatches, type InboxFeatures } from '@/components/inbox/inbox-list-api';
import {
  applyRealtimeInsert,
  applyMessageUpdate,
  mergeFetchedPage,
  prependOlderMessages,
} from '@/lib/inbox/optimistic-messages';
import { isQuietCampaignMessage } from '@/lib/broadcasts/message-origin';
import { latestCustomerMessageAt } from '@/lib/inbox/session';
import type {
  Conversation,
  Message,
  Contact,
  ConversationStatus,
} from '@/types';
import { useRealtime } from '@/hooks/use-realtime';
import { useMutedChats } from '@/components/inbox/chat-tools/muted-chats';
import { ForwardDialog } from '@/components/inbox/chat-tools/forward-dialog';
import { onOwnUnread, ownMarksSoFar, readsOwnOnly, saveOwnUnread, withNewerMarks, withOwnUnread } from '@/components/inbox/chat-tools/own-unread';
import { StarredDialog } from '@/components/inbox/chat-tools/starred-dialog';
import { ConversationList, rowName, type ListTools, type RowAction } from '@/components/inbox/conversation-list';
import { NewMessageDialog } from '@/components/inbox/new-message-dialog';
import { composeStore, composeTarget } from '@/components/inbox/open-by-phone';
import { useAuth } from '@/hooks/use-auth';
import { isDeletedMessage } from '@/lib/inbox/deleted-message';
import { isHiddenMessage } from '@/lib/inbox/hidden-message';
import { MessageThread, type ThreadActions } from '@/components/inbox/message-thread';
import { readVoiceRow, useVoiceAccess } from '@/components/inbox/voice-access';
import { ChatPreview } from '@/components/inbox/chat-preview';
import { ChatTabStrip, readTabRows, useChatTabs } from '@/components/inbox/chat-tabs';
import { chatTabsKey, neighbourTab, TABS_MAX } from '@/components/inbox/chat-tabs-storage';
import type { TypedText } from '@/components/inbox/message-composer';
import { ShortcutHelp } from '@/components/inbox/shortcut-help';
import { useInboxLayout } from '@/components/inbox/use-inbox-layout';
import { useInboxShortcuts } from '@/components/inbox/use-inbox-shortcuts';
import { VoicePlayer, VoicePlayerBar, VoicePlayerProvider } from '@/components/inbox/voice-player';
import { ContactSidebar } from '@/components/inbox/contact-sidebar';
import { CrmProposalBanner, useCrmProposals } from '@/components/inbox/crm-proposals';
import { Bdi } from '@/components/ui/bdi';
import { ChannelGlyph } from '@/components/inbox/channel-glyph';
import { useMessengerPages, type MessengerPageOption } from '@/components/messenger/use-messenger-pages';
import { messengerPageProblem, type MessengerPageProblem } from '@/lib/messenger/composer';
import { InboxBanners, type InboxBannerRow } from '@/components/inbox/inbox-banners';
import { conversationChannel } from '@/components/inbox/channel-badge';
import { authFetch } from '@/lib/auth/client';
import { useConversationPresence } from '@/components/inbox/use-conversation-presence';
import Link from 'next/link';
import { InboxSearch } from '@/components/inbox/search/inbox-search';
import { useInboxFolders } from '@/components/inbox/use-inbox-folders';
import { isArchived, parseInboxFilter, withoutSnoozed } from '@/lib/inbox/inbox-filters';
import { useChatClosing } from '@/components/inbox/close-reason-dialog';
import { archiveConversation, closeConversation, leavesArchiveList, saveConversation } from '@/components/inbox/resolve-api';
import { leavesList } from '@/components/inbox/spam/use-thread-spam';
import { panelReloadFor, type PanelChange } from '@/lib/inbox/panel-reload';
import { forgetLinkMessage, useLinkJump } from '@/components/inbox/search/use-link-jump';
import {
  jumpRequestFor,
  type JumpRequest,
} from '@/components/inbox/search/search-request';
import {
  Dialog,
  DialogContent,
  DialogTitle,
} from '@/components/ui/dialog';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { Camera, TextSearch, WifiOff } from 'lucide-react';
import { toast } from 'sonner';
import { cn } from '@/lib/utils';

// Remembers the agent's show/hide choice for the desktop contact panel
// across reloads and sessions (device-scoped, like the theme prefs).
const CONTACT_PANEL_STORAGE_KEY = 'wacrm:inbox:contact-panel-open';

// `useSearchParams` (the `?c=<id>` deep link below) requires a Suspense
// boundary or the production build bails to CSR and errors out. Thin
// wrapper supplies it; the inner component holds all the inbox state.
export function InboxView({ channel, collision }: { channel: InboxScope; collision?: boolean }) {
  return (
    <Suspense fallback={null}>
      <InboxViewInner key={channel} scope={channel} collision={collision} />
    </Suspense>
  );
}

function InboxViewInner({ scope, collision }: { scope: InboxScope; collision?: boolean }) {
  const t = useTranslations('Inbox.page');
  const tThread = useTranslations('Inbox.messageThread');
  const tSidebar = useTranslations('Inbox.sidebar');
  const tChannel = useTranslations('Inbox.channel');
  const tSearch = useTranslations('InboxSearch');
  const tTools = useTranslations('ChatTools');
  const tRow = useTranslations('Inbox.rowMenu');
  const tList = useTranslations('Inbox.conversationList');
  const tMessenger = useTranslations('Inbox.messenger');
  const tResolve = useTranslations('InboxResolve');
  const tTabs = useTranslations('FindTools.tabs');
  const { user, accountId, canSendMessages, canEditSettings, accountRole } = useAuth();
  const messengerPages = useMessengerPages();
  const tNew = useTranslations('Inbox.newMessage');
  const [newMessageOpen, setNewMessageOpen] = useState(false);
  // v2.1-k: an /inbox/open link with no visible chat for its number lands on ?compose=1 (the digits wait in sessionStorage).
  const [composeDigits, setComposeDigits] = useState<string | null>(null);
  const composeHandledRef = useRef(false);
  const router = useRouter();
  const searchParams = useSearchParams();
  const basePath = inboxPath(scope);
  const { data: workspaceChannels } = useWorkspaceChannels();
  const enabledChannels = workspaceChannels?.enabled;
  // Website chat (v1.2-w3) and Messenger (v2.3-f): their chats are listed only here in the All view, which then stays.
  const allViewStays = allViewInUse(workspaceChannels);
  /**
   * `?c=<id>` deep-link support. Used when landing here from the
   * dashboard's recent-conversations list so the right thread opens
   * automatically instead of showing the empty center panel.
   */
  const deepLinkConvId = searchParams.get('c');
  // A01: a copied link may name a message too (&m=); the thread then jumps to it.
  const chatToolsOn = workspaceChannels?.chatTools === true;
  const deepLinkMessageId = searchParams.get('m');
  // spam-a: which optional parts are on, from the list's first page.
  const [features, setFeatures] = useState<InboxFeatures | null>(null);
  // A04: the alert of a reminder about one message leads to it too.
  const linksOn = chatToolsOn || features?.schedule_tools === true;
  // The linked chat that could not be opened, and whether it was the request that failed.
  const [deepLinkMissing, setDeepLinkMissing] = useState<{ id: string; failed: boolean } | null>(null);

  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [activeConversation, setActiveConversation] =
    useState<Conversation | null>(null);
  const [activeContact, setActiveContact] = useState<Contact | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [whatsappConnected, setWhatsappConnected] = useState<boolean | null>(
    null
  );
  // Phase 11: Instagram accounts needing attention. Empty while Instagram is
  // off (the status route answers {enabled:false} and never calls Meta).
  const [instagramAccounts, setInstagramAccounts] = useState<InstagramBannerAccount[]>([]);
  const [instagramHumanAgent, setInstagramHumanAgent] = useState(false);
  /**
   * Bumped whenever we want children (ConversationList, MessageThread)
   * to refetch from the DB — used as a safety net against missed
   * realtime events. Bumped on WS reconnect and on tab visibility →
   * visible. The initial mount fetches don't depend on this; they fire
   * once on conversationId-change as usual.
   */
  const [resyncToken, setResyncToken] = useState(0);

  /**
   * Whether the desktop contact sidebar (tags / deals / notes) is shown.
   * Defaults to `true` (the historical behaviour) and is restored from
   * localStorage after mount. We deliberately do NOT read localStorage in
   * the initializer: the server renders with `true`, so reading a stored
   * `false` synchronously would produce a hydration mismatch. The effect
   * below reconciles to the stored value right after mount instead.
   */
  const [contactPanelOpen, setContactPanelOpen] = useState(true);
  useEffect(() => {
    try {
      const stored = localStorage.getItem(CONTACT_PANEL_STORAGE_KEY);
      if (stored !== null) setContactPanelOpen(stored === 'true');
    } catch {
      // localStorage can throw in private-browsing / sandboxed contexts.
    }
  }, []);

  /**
   * Below 1366px the three columns do not fit (the thread was crushed to a
   * few words per line), so the contact panel becomes a slide-over over the
   * thread: closed until asked for, tied to the conversation it was opened
   * for (switching chats closes it), and never saved. From 1366px the 280px
   * panel sits beside the chat, keeping the saved side-panel preference above.
   */
  const widePanel = useMatchMedia('(min-width: 1366px)');
  const [overlayFor, setOverlayFor] = useState<string | null>(null);
  const activeConversationId = activeConversation?.id ?? null;
  // v1.1-f (INBOX_COLLISION_ENABLED): teammates on the same chat. Without the prop the hook does nothing.
  const presence = useConversationPresence({ enabled: !!collision, conversationId: activeConversationId, canType: canSendMessages });
  const presenceOthers = presence.others;
  const presenceTyping = presence.notifyTyping;
  const presenceStop = presence.stopTyping;
  const threadCollision = useMemo(
    () => (collision ? { others: presenceOthers, onTyping: presenceTyping, onStopTyping: presenceStop } : undefined),
    [collision, presenceOthers, presenceTyping, presenceStop]
  );
  const panelShown = widePanel ? contactPanelOpen : overlayFor !== null && overlayFor === activeConversationId;

  const handleToggleContactPanel = useCallback(() => {
    if (!widePanel) {
      setOverlayFor((open) => (open ? null : activeConversationId));
      return;
    }
    setContactPanelOpen((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(CONTACT_PANEL_STORAGE_KEY, String(next));
      } catch {
        // Persistence is best-effort; ignore storage failures.
      }
      return next;
    });
  }, [widePanel, activeConversationId]);

  // v3.4-e: what the AI proposes to change in the CRM. A proposal comes minutes after the message, so each new one of the customer looks again.
  const crmProposals = useCrmProposals(activeConversationId, canSendMessages && workspaceChannels?.crm === true,
    messages.findLast((m) => m.conversation_id === activeConversationId && m.sender_type === 'customer')?.id);
  const reviewCrmProposals = () => {
    crmProposals.show();
    if (!panelShown) handleToggleContactPanel();
  };

  // Escape closes the slide-over.
  useEffect(() => {
    if (widePanel || !overlayFor) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOverlayFor(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [widePanel, overlayFor]);

  // The slide-over is modal: the list and thread behind it leave the focus order and the
  // accessibility tree, focus moves into the panel, and it returns to the toggle on close.
  const overlayRef = useRef<HTMLDivElement>(null);
  const overlayOpen = panelShown && !widePanel;
  useEffect(() => {
    const panel = overlayRef.current;
    if (!overlayOpen || !panel?.parentElement) return;
    const opener = document.activeElement as HTMLElement | null;
    const behind = [...panel.parentElement.children].filter(
      (el): el is HTMLElement => el !== panel && el instanceof HTMLElement && el.tagName !== 'BUTTON',
    );
    behind.forEach((el) => el.setAttribute('inert', ''));
    panel.focus();
    return () => {
      behind.forEach((el) => el.removeAttribute('inert'));
      if (opener?.isConnected) opener.focus();
    };
  }, [overlayOpen]);

  // Fire the deep-link auto-select exactly once per URL — subsequent
  // list refreshes (realtime, manual refetch) must not snap the user
  // back to the deep-linked conversation if they've already clicked
  // elsewhere.
  const autoSelectedForDeepLinkRef = useRef<string | null>(null);
  // The chat the address names, until the member opens or closes a chat: the address follows only after the server
  // answers, and a list read again meanwhile, or a late answer about the old link, must not bring the old chat back.
  const liveDeepLinkRef = useRef(deepLinkConvId);
  useEffect(() => {
    liveDeepLinkRef.current = deepLinkConvId;
  }, [deepLinkConvId]);
  /** The chat whose opening added a step to the browser history (phones). */
  const pushedForRef = useRef<string | null>(null);
  // Search-hit jump for the open thread (see handleOpenSearchResult).
  const [jumpRequest, setJumpRequest] = useState<JumpRequest | null>(null);
  const jumpNonceRef = useRef(0);
  const wantedJump = useLinkJump(linksOn, deepLinkConvId, deepLinkMessageId, jumpRequest, setJumpRequest);

  /**
   * Conversations of another channel seen by this channel inbox's realtime
   * subscription (it receives every channel's events). Remembered so their
   * messages are dropped without a refetch each time. Always empty in the All view.
   */
  const otherChannelConvIdsRef = useRef<Set<string>>(new Set());
  const belongsHere = useCallback(
    (conversation: { id: string; channel?: string | null }) => {
      if (inScope(scope, conversation)) return true;
      otherChannelConvIdsRef.current.add(conversation.id);
      return false;
    },
    [scope]
  );

  // v2.1-k: ?compose=1 opens New message once with the number filled in, then leaves the URL.
  const composeParam = searchParams.get('compose');
  // Waits for the role, and in the All view for the channels: with one channel the effect below moves to that inbox, keeping the query.
  const composeWaits = !accountRole || (scope === 'all' && (!enabledChannels || (!deepLinkConvId && !allViewStays && enabledChannels.length === 1)));
  useEffect(() => {
    if (!composeParam || composeHandledRef.current || composeWaits) return;
    composeHandledRef.current = true;
    const { digits, path } = composeTarget(searchParams, basePath, composeStore());
    if (digits && canSendMessages) {
      setComposeDigits(digits);
      setNewMessageOpen(true);
    }
    router.replace(path, { scroll: false });
  }, [composeParam, composeWaits, canSendMessages, searchParams, router, basePath]);

  // The server page sends /inbox to the one enabled channel's inbox; this
  // covers a request it could not resolve (an access cookie refreshed later).
  // A ?c= link stays: the All view lists and opens that conversation.
  useEffect(() => {
    if (scope !== 'all' || deepLinkConvId || allViewStays || enabledChannels?.length !== 1) return;
    const query = searchParams.toString();
    router.replace(`${inboxPath(enabledChannels[0])}${query ? `?${query}` : ''}`, { scroll: false });
  }, [scope, deepLinkConvId, allViewStays, enabledChannels, router, searchParams]);

  /**
   * Synchronous mirror of the conversation ids currently in `conversations`
   * state. Event handlers need to know "do we already have this conv?"
   * without waiting for a setState updater to run — updaters fire during
   * reconciliation, *after* the synchronous handler code returns, so a
   * `let foundInList = false; setState(p => { foundInList = ...; return ... })`
   * flag reads as `false` in the same tick (this exact bug shipped in #105
   * and caused #106: every incoming message and every status flip fired a
   * redundant DB hydrate, swamping the db client and starving the
   * realtime channel). The ref is kept in sync via the effect below.
   */
  const knownConvIdsRef = useRef<Set<string>>(new Set());
  // A01: those with the member's own unread mark.
  const ownUnreadIdsRef = useRef<string[]>([]);
  useEffect(() => {
    const next = new Set<string>();
    for (const c of conversations) next.add(c.id);
    knownConvIdsRef.current = next;
    ownUnreadIdsRef.current = conversations.filter((c) => c.unread_for_me === true).map((c) => c.id);
  }, [conversations]);

  /**
   * The list is filtered and paged by the server (GET /api/inbox/conversations).
   * Its current query, order and whether more pages remain, as the list reports
   * them, so a realtime event is checked against the same filter.
   */
  const listStateRef = useRef<{ params: string; order: ListOrder; hasMore: boolean }>({ params: '', order: 'recent', hasMore: false });
  const handleListState = useCallback((state: { params: string; order: ListOrder; hasMore: boolean }) => {
    listStateRef.current = state;
  }, []);
  const activeIdRef = useRef<string | null>(null);
  useEffect(() => {
    activeIdRef.current = activeConversation?.id ?? null;
  });
  /** Whether the list has a view or narrowing (every row of an unfiltered list matches). */
  const listFiltered = () => {
    const params = new URLSearchParams(listStateRef.current.params);
    params.delete('scope');
    return params.size > 0;
  };

  // Conversations a realtime event named that must be checked against the
  // list's filter: one batched request (ids=) answers which match now, with
  // their row and contact (realtime payloads carry neither the contact nor the
  // computed reply times). A match is added or refreshed in place, a row that
  // no longer matches leaves the list; the rest of the list is not refetched.
  const pendingChecksRef = useRef<Set<string>>(new Set());
  const checkTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flushChecksRef = useRef<() => void>(() => undefined);
  useEffect(() => {
    flushChecksRef.current = () => {
      checkTimerRef.current = null;
      const ids = [...pendingChecksRef.current].slice(0, 100);
      if (!ids.length) return;
      for (const id of ids) pendingChecksRef.current.delete(id);
      if (pendingChecksRef.current.size) checkTimerRef.current = setTimeout(() => flushChecksRef.current(), 300);
      const state = listStateRef.current;
      const marks = ownMarksSoFar();
      fetchListMatches(state.params, ids)
        .then((changes) => {
          // A new filter loads its own first page.
          if (listStateRef.current.params !== state.params) return;
          const current = listStateRef.current;
          setConversations((prev) => upsertListRows(prev, withNewerMarks(changes.conversations, marks), {
            order: current.order,
            hasMore: current.hasMore,
            activeId: activeIdRef.current,
            removedIds: changes.removedIds,
          }));
        })
        .catch(() => {
          // The next resync catches up.
        });
    };
  });
  const hydrateConversation = useCallback((convId: string) => {
    if (otherChannelConvIdsRef.current.has(convId)) return;
    pendingChecksRef.current.add(convId);
    if (!checkTimerRef.current) checkTimerRef.current = setTimeout(() => flushChecksRef.current(), 300);
  }, []);
  useEffect(() => () => {
    if (checkTimerRef.current) clearTimeout(checkTimerRef.current);
  }, []);

  // Check WhatsApp connection status on mount (the WhatsApp inbox's banner only).
  useEffect(() => {
    if (scope !== 'whatsapp') return;
    const checkConnection = async () => {
      const db = createClient();
      const {
        data: { session },
      } = await db.auth.getSession();
      const user = session?.user;

      if (!user) return;

      // The demo workspace never connects a number and its banner already says so: no strip.
      const demo = await authFetch('/api/auth/session', { cache: 'no-store' })
        .then((r) => (r.ok ? (r.json() as Promise<{ session?: { demo?: unknown } | null }>) : null))
        .then((body) => body?.session?.demo === true)
        .catch(() => false);
      if (demo) return;

      // whatsapp_config is one-row-per-account post-multi-user, so
      // the previous `.eq('user_id', user.id)` would miss the row
      // for any teammate who didn't personally save the config —
      // the "WhatsApp not connected" banner would show in the
      // shared inbox even though the admin had it configured.
      // Resolve account_id via the profile and query by that.
      const { data: profile } = await db
        .from('profiles')
        .select('account_id')
        .eq('user_id', user.id)
        .maybeSingle();
      const accountId = profile?.account_id as string | undefined;
      if (!accountId) {
        setWhatsappConnected(false);
        return;
      }

      // A workspace can connect several numbers; the banner shows only
      // when none of them is connected.
      const { data } = await db
        .from('whatsapp_config')
        .select('status')
        .eq('account_id', accountId);

      setWhatsappConnected(
        ((data ?? []) as { status?: string }[]).some((row) => row.status === 'connected')
      );
    };

    checkConnection();
  }, [scope]);

  // Instagram account state: the Instagram inbox's banners, and the HUMAN_AGENT
  // reply window for Instagram threads (which the WhatsApp inbox never opens).
  useEffect(() => {
    if (scope === 'whatsapp') return;
    let cancelled = false;
    void (async () => {
      try {
        const res = await authFetch('/api/instagram/status');
        if (!res.ok) return;
        const body = (await res.json().catch(() => null)) as InstagramStatusBody | null;
        if (cancelled || !body?.enabled) return;
        if (Array.isArray(body.accounts)) setInstagramAccounts(body.accounts);
        setInstagramHumanAgent(body.humanAgentEnabled === true);
      } catch {
        // The banner is advisory; the inbox works without it.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [scope]);

  // Stage 5 folders (labels, favourites, the member's pending reminders and snoozes).
  const folderFilter = parseInboxFilter(searchParams.get('filter'));
  // The server applies the Failed folder itself, so its ids are not loaded here.
  const folders = useInboxFolders(scope, resyncToken);
  // The member's own pending snoozes: a snoozed conversation leaves their list until the time passes
  // (or they wake it) and comes back by itself. Personal; nobody else's list changes. The Reminders
  // and Archived folders list snoozed conversations too (showsSnoozed).
  const [snoozeClock, setSnoozeClock] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setSnoozeClock(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  // A snooze that just ran out: the server left that conversation out of the
  // pages, so ask whether it matches now (it comes back in its place).
  const lastSnoozeTickRef = useRef(snoozeClock);
  useEffect(() => {
    const since = lastSnoozeTickRef.current;
    lastSnoozeTickRef.current = snoozeClock;
    for (const r of folders.reminders) {
      const at = Date.parse(r.remind_at);
      if (r.kind === 'snooze' && at > since && at <= snoozeClock) hydrateConversation(r.conversation_id);
    }
  }, [snoozeClock, folders.reminders, hydrateConversation]);
  const listedConversations = useMemo(
    () => withoutSnoozed(conversations, folderFilter, folders.reminders, snoozeClock, activeConversation?.id),
    [folderFilter, folders.reminders, snoozeClock, conversations, activeConversation?.id]
  );

  // The close below needs the address, which the realtime handler must not depend on.
  const closeConversationRef = useRef<() => void>(() => {});

  // A01: a message of the open chat that was hidden or deleted leaves an open Starred or Files panel, and so do the
  // messages of a chat that was cleared or deleted (225). Once per message:
  // it may be updated again, and the member's own hiding reaches the thread before its event does.
  const goneMessagesRef = useRef<Set<string>>(new Set());
  const [goneRevision, setGoneRevision] = useState(0);
  // A02 (201): one voice note player for the whole inbox; null while the switch is off. It stops when the inbox closes.
  const [voicePlayer] = useState(() => new VoicePlayer());
  const voice = workspaceChannels?.composerTools === true ? voicePlayer : null;
  useEffect(() => voice?.attach(), [voice]);
  const [clearedRevision, setClearedRevision] = useState(0);
  // Many chats can go at once (contacts deleted in bulk): read again once, when the events stop.
  const goneTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const chatGone = useCallback(() => {
    clearTimeout(goneTimerRef.current);
    goneTimerRef.current = setTimeout(() => setGoneRevision((n) => n + 1), 300);
  }, []);

  // A03 (205): chat tabs, the preview and the keyboard shortcuts, all only with `findTools`.
  const inboxLayout = useInboxLayout();
  const findTools = inboxLayout.on;
  const wideTabs = useMatchMedia('(min-width: 1024px)');
  const tabs = useChatTabs({
    storageKey: findTools && accountId && user?.id ? chatTabsKey(accountId, user.id, scope) : null,
    scope,
    conversations,
    resyncToken,
    onGone: (ids) => {
      if (activeIdRef.current && ids.includes(activeIdRef.current)) closeConversationRef.current();
    },
  });
  const { ids: tabIds, add: addTab, remove: removeTab, keep: keepTab, check: checkTabs } = tabs;
  const [previewed, setPreviewed] = useState<Conversation | null>(null);
  const [previewRevision, setPreviewRevision] = useState(0);
  // Read by the realtime handlers, which must not be rebuilt for it.
  const watchedRef = useRef<{ tabs: readonly string[]; preview: string | null }>({ tabs: [], preview: null });
  useEffect(() => {
    watchedRef.current = { tabs: tabIds, preview: previewed?.id ?? null };
  });
  useEffect(() => {
    if (activeConversation) keepTab(activeConversation);
  }, [activeConversation, keepTab]);
  // Caught up again: the preview of a chat that is gone, or no longer the member's, closes.
  useEffect(() => {
    const id = watchedRef.current.preview;
    if (!id) return;
    let stale = false;
    void readTabRows([id], scope).then((found) => {
      if (!stale && found && !found.length) setPreviewed((prev) => (prev?.id === id ? null : prev));
    });
    return () => {
      stale = true;
    };
  }, [resyncToken, scope]);
  // Typed text stays for the open chat and the chats in tabs, in memory only.
  const [typedTexts] = useState(() => new Map<string, TypedText>());
  useEffect(() => {
    for (const id of [...typedTexts.keys()]) if (id !== activeConversationId && !tabIds.includes(id)) typedTexts.delete(id);
  }, [typedTexts, activeConversationId, tabIds]);
  // Nothing reads it once the inbox is left: a refused scheduled message must not be put there.
  useEffect(() => () => typedTexts.clear(), [typedTexts]);

  // Handle realtime message events
  const handleMessageEvent = useCallback(
    (event: { eventType: string; new: Message; old: Partial<Message> }) => {
      const previewId = watchedRef.current.preview;
      if (previewId && (event.new?.conversation_id === previewId || event.old?.conversation_id === previewId)) setPreviewRevision((n) => n + 1);
      // A01 225: a removal without a message id says the whole chat was cleared: load what is left of it.
      if (event.eventType === 'DELETE' && !event.old.id && event.old.conversation_id) {
        chatGone();
        void voice?.check(readVoiceRow);
        if (activeConversation?.id === event.old.conversation_id) {
          setClearedRevision((n) => n + 1);
          setMessages([]);
          setResyncToken((token) => token + 1);
        }
        if (knownConvIdsRef.current.has(event.old.conversation_id)) hydrateConversation(event.old.conversation_id);
        return;
      }
      const newMsg = event.new;
      if (event.eventType === 'DELETE') voice?.messageGone(event.old.id);
      // A message of a conversation on another channel has no place in this inbox.
      if (otherChannelConvIdsRef.current.has(newMsg.conversation_id)) return;
      // Reply timestamps are computed by the tenant-scoped read model, not in realtime row payloads.
      if (newMsg.sender_type === 'agent' || newMsg.sender_type === 'bot') {
        void hydrateConversation(newMsg.conversation_id);
      }

      if (event.eventType === 'INSERT') {
        // Add to messages if it belongs to active conversation
        if (
          activeConversation &&
          newMsg.conversation_id === activeConversation.id
        ) {
          setMessages((prev) => applyRealtimeInsert(prev, newMsg));
        }

        // Update conversation list preview. We need to know *synchronously*
        // whether the conv is already in state to decide between patching
        // the preview and triggering a hydrate — see the comment on
        // knownConvIdsRef for why a closure flag inside the updater would
        // always read false here.
        if (isQuietCampaignMessage(newMsg.interactive_payload)) {
          // Backlog 71: the chat stays where it is; the refresh above reads the rest.
        } else if (knownConvIdsRef.current.has(newMsg.conversation_id)) {
          // Patched in place, then moved to its place in the list order.
          setConversations((prev) => {
            const loaded = prev.find((c) => c.id === newMsg.conversation_id);
            if (!loaded) return prev;
            const patched = {
              ...loaded,
              last_message_text: newMsg.content_text ?? '',
              last_message_at: newMsg.created_at,
              last_customer_message_at: latestCustomerMessageAt(loaded.last_customer_message_at, newMsg),
              unread_count: activeConversation?.id === newMsg.conversation_id ? 0 : loaded.unread_count + 1,
            };
            return upsertListRows(prev, [patched], { order: listStateRef.current.order, hasMore: listStateRef.current.hasMore, activeId: activeConversation?.id });
          });
          // A view that depends on messages (unread, waiting, the 24-hour window) may no longer hold it.
          if (listFiltered()) hydrateConversation(newMsg.conversation_id);
        } else {
          // First time we're seeing this conv: the conv-INSERT event
          // hasn't landed yet, or was missed. Hydrate from the DB so
          // the row surfaces with its `contact` joined; the conv-UPDATE
          // event the webhook emits right after the message INSERT will
          // converge state when it arrives.
          hydrateConversation(newMsg.conversation_id);
        }
      }

      if (event.eventType === 'UPDATE') {
        if (!isHiddenMessage(newMsg) && !isDeletedMessage(newMsg)) goneMessagesRef.current.delete(newMsg.id);
        else if (!goneMessagesRef.current.has(newMsg.id)) {
          goneMessagesRef.current.add(newMsg.id);
          voice?.messageGone(newMsg.id);
          if (newMsg.conversation_id === activeConversation?.id) setGoneRevision((n) => n + 1);
        }
        // A04: the starred list quotes the text, so it is read again after an edit.
        if (newMsg.conversation_id === activeConversation?.id && newMsg.edited_by_customer_at !== event.old?.edited_by_customer_at) setGoneRevision((n) => n + 1);
        // v2.4-j: a message hidden from the team leaves an agent's or viewer's thread; owners and admins keep
        // their copy (the event no longer carries its content, so the merge keeps what they already have).
        if (isHiddenMessage(newMsg) && accountRole !== 'owner' && accountRole !== 'admin') {
          setMessages((prev) => prev.filter((m) => m.id !== newMsg.id));
          return;
        }
        // Update message status
        setMessages((prev) =>
          prev.map((m) => (m.id === newMsg.id ? { ...m, ...newMsg } : m))
        );
      }
    },
    [activeConversation, hydrateConversation, accountRole, chatGone, voice]
  );

  // Handle realtime conversation events
  const handleConversationEvent = useCallback(
    (event: {
      eventType: string;
      new: Conversation;
      old: Partial<Conversation>;
    }) => {
      const conv = event.new;
      if (event.eventType === 'DELETE') voice?.chatGone(event.old.id);
      // Rows carry their channel (null is WhatsApp); another channel's
      // conversation is remembered and skipped. A payload without the field
      // is settled by the hydrate below, which reads the row.
      if (conv.channel !== undefined && !belongsHere(conv)) return;

      // The chat was deleted (A01 225, or with its contact): it leaves the list, and an open one closes.
      if (event.eventType === 'DELETE') {
        const id = event.old.id;
        setConversations((prev) => prev.filter((c) => c.id !== id));
        chatGone();
        if (id) removeTab(id);
        setPreviewed((prev) => (prev?.id === id ? null : prev));
        if (id && activeConversation?.id === id) closeConversationRef.current();
        return;
      }

      if (event.eventType === 'INSERT') {
        // A new conversation joins the list (in its place) once the server
        // says it matches the filter; the check also brings its contact.
        if (!knownConvIdsRef.current.has(conv.id)) hydrateConversation(conv.id);
      }

      if (event.eventType === 'UPDATE') {
        if (watchedRef.current.tabs.includes(conv.id)) checkTabs();
        if (knownConvIdsRef.current.has(conv.id)) {
          // If this UPDATE is for the conv the user is currently viewing,
          // suppress the incoming unread_count — the user is reading it
          // RIGHT NOW, so any positive value would just flicker the badge
          // back on for the ~100ms it takes for the reset effect's server
          // UPDATE to round-trip. Non-active convs take the value as-is.
          const isActive = activeConversation?.id === conv.id;
          setConversations((prev) => {
            const loaded = prev.find((c) => c.id === conv.id);
            if (!loaded) return prev;
            const patched = { ...loaded, ...conv, contact: loaded.contact, unread_count: isActive ? 0 : conv.unread_count };
            return upsertListRows(prev, [patched], { order: listStateRef.current.order, hasMore: listStateRef.current.hasMore, activeId: activeConversation?.id });
          });
          // In place; a filtered list also asks whether it still matches (resolved, reassigned, read), and every list
          // does for a chat that went to Spam or was archived.
          if (listFiltered() || (features?.spam && conv.spam_at) || (features?.archive && isArchived(conv))) hydrateConversation(conv.id);
        } else {
          // UPDATE arrived before the INSERT (or after a missed INSERT)
          // — fetch the row so it surfaces with its contact joined. The
          // patch contained in `conv` will already be reflected in what
          // the hydrate fetch returns.
          hydrateConversation(conv.id);
        }

        // Update active conversation if it changed
        setActiveConversation((prev) => (prev?.id === conv.id ? { ...prev, ...conv } : prev));
      }
    },
    [activeConversation, hydrateConversation, belongsHere, features, chatGone, voice, removeTab, checkTabs]
  );

  // Subscribe to realtime. The `isConnected` flag below feeds the
  // reconnect resync: realtime is best-effort and events sent while the
  // WS was disconnected (laptop sleep, network blip, background-tab
  // throttle) are simply lost. We need a way to catch up.
  // The contact panel reloads only on a change to its contact or that contact's deals (src/lib/inbox/panel-reload.ts).
  const [panelChange, setPanelChange] = useState<PanelChange | null>(null);
  const activeContactId = activeContact?.id;
  const handleRecordEvent = useCallback(
    (table: 'contacts' | 'deals', event: { new: Record<string, unknown>; old: Record<string, unknown> }) => {
      const kind = panelReloadFor(table, event, activeContactId);
      if (kind) setPanelChange((prev) => ({ kind, seq: (prev?.seq ?? 0) + 1 }));
    },
    [activeContactId]
  );
  const { isConnected } = useRealtime({
    channelName: 'inbox-realtime',
    onMessageEvent: handleMessageEvent,
    onConversationEvent: handleConversationEvent,
    onResync: () => setResyncToken((token) => token + 1),
    onRecordEvent: handleRecordEvent,
    enabled: true,
  });
  useVoiceAccess(voice, resyncToken, isConnected);

  /**
   * Bump `resyncToken` whenever the realtime channel transitions from
   * disconnected → connected *after* the initial connect. The initial
   * connect is covered by the children's on-mount fetches; only later
   * reconnects need a manual refetch to fill the gap.
   *
   * Tracked via a `was-connected` ref rather than a count so that React
   * strict-mode's dev-only effect double-fire doesn't read as a
   * reconnect.
   */
  const wasConnectedRef = useRef(false);
  const initialConnectDoneRef = useRef(false);
  useEffect(() => {
    if (isConnected && !wasConnectedRef.current) {
      // false → true transition
      if (initialConnectDoneRef.current) {
        setResyncToken((n) => n + 1);
      } else {
        initialConnectDoneRef.current = true;
      }
    }
    wasConnectedRef.current = isConnected;
  }, [isConnected]);

  /**
   * Refetch when the tab regains focus. Background tabs may have their
   * WS throttled by the browser even without a full disconnect, so a
   * visibilitychange → visible is a reliable signal that we may have
   * missed events. Cheap to fire; the children dedupe on their own.
   */
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        setResyncToken((n) => n + 1);
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  const resolveDeepLink = useCallback(
    (loaded: Conversation[]) => {
      // Resolve a pending deep-link here rather than in an effect — this
      // is an event handler, so the setState calls below are allowed by
      // react-hooks/set-state-in-effect. Runs once per ?c=<id> URL value
      // via the ref, so realtime refreshes of the list can't snap the
      // user back to the deep-linked thread after they've navigated.
      if (
        deepLinkConvId &&
        liveDeepLinkRef.current === deepLinkConvId &&
        autoSelectedForDeepLinkRef.current !== deepLinkConvId &&
        loaded.length > 0
      ) {
        autoSelectedForDeepLinkRef.current = deepLinkConvId;
        // If the deep-linked conversation is already the active one
        // (e.g. because the user clicked it in the list and we
        // router.replace()'d the URL, which made the ConversationList
        // refetch and land us back here), do NOT re-apply it. Doing so
        // would setMessages([]) on a thread whose messages have
        // already been loaded by MessageThread — and because
        // conversationId didn't change, MessageThread wouldn't
        // refetch. The thread would read "No messages yet" until a
        // full page reload rehydrated state from scratch.
        if (activeConversation?.id === deepLinkConvId) return;
        const match = loaded.find((c) => c.id === deepLinkConvId);
        if (match) {
          setActiveConversation(match);
          setActiveContact(match.contact ?? null);
          setMessages([]);
          // Mirror the optimistic unread reset that handleSelectConversation
          // does — the user just deep-linked into this conv, treat that the
          // same as a click. Leaves activeConversation.unread_count alone so
          // the MessageThread reset effect still fires the server UPDATE.
          if (match.unread_count > 0) {
            setConversations((prev) =>
              prev.map((c) =>
                c.id === match.id ? { ...c, unread_count: 0 } : c
              )
            );
          }
        }
      }
    },
    [deepLinkConvId, activeConversation?.id]
  );

  // A ?c=<id> conversation the loaded page does not hold (older, or outside
  // the filter) is read on its own, so a deep link always opens its thread.
  const deepLinkFetchRef = useRef<string | null>(null);
  const resolveDeepLinkOrFetch = useCallback(
    (loaded: Conversation[]) => {
      if (deepLinkConvId && liveDeepLinkRef.current === deepLinkConvId && !loaded.some((c) => c.id === deepLinkConvId) && deepLinkFetchRef.current !== deepLinkConvId
        && autoSelectedForDeepLinkRef.current !== deepLinkConvId) {
        deepLinkFetchRef.current = deepLinkConvId;
        let query = createClient().from('conversations').select(CONVERSATION_SELECT).eq('id', deepLinkConvId);
        if (scope !== 'all') query = query.eq('channel', scope);
        void query.maybeSingle().then(({ data, error }) => {
          if (data) resolveDeepLink([normalizeConversation(data)]);
          else if (liveDeepLinkRef.current === deepLinkConvId) setDeepLinkMissing({ id: deepLinkConvId, failed: !!error });
        });
        return;
      }
      resolveDeepLink(loaded);
    },
    [deepLinkConvId, resolveDeepLink, scope]
  );

  // Said once the channel state is known, which may come after the chat's own answer.
  useEffect(() => {
    if (linksOn && deepLinkMissing) toast.error(deepLinkMissing.failed ? t('openConversationFailed') : tTools('chatUnavailable'));
  }, [linksOn, deepLinkMissing, t, tTools]);

  // The first page of the list's filter replaces the rows; the open thread stays.
  const handleConversationsLoaded = useCallback(
    (loaded: Conversation[]) => {
      const activeId = activeIdRef.current;
      // A page may hold the same conversation twice (a row moved while the page was read): keep the first.
      const seen = new Set<string>();
      const unique = loaded.filter((c) => {
        if (seen.has(c.id)) return false;
        seen.add(c.id);
        return true;
      });
      setConversations(activeId ? unique.map((c) => (c.id === activeId ? { ...c, unread_count: 0 } : c)) : unique);
      resolveDeepLinkOrFetch(loaded);
    },
    [resolveDeepLinkOrFetch]
  );

  // A further page (infinite scroll) goes below the loaded rows.
  // A loaded copy of a row the page also holds is replaced by the fresh one, in its place.
  const handleConversationsAppended = useCallback((page: Conversation[]) => {
    setConversations((prev) => upsertListRows(prev, page, { order: listStateRef.current.order, hasMore: false, activeId: activeIdRef.current }));
  }, []);

  // A resync between full reloads: patch in only the conversations that
  // changed (or drop those that left the filter), so the list keeps its rows
  // and the open thread is untouched. A ?c=<id> link opened since the last
  // sync (a notification click) is resolved against the changed rows and the
  // list already loaded.
  const handleConversationsChanged = useCallback(
    (changes: { conversations: Conversation[]; removedIds: string[] }) => {
      const state = listStateRef.current;
      setConversations((prev) => upsertListRows(prev, changes.conversations, {
        order: state.order,
        hasMore: state.hasMore,
        activeId: activeConversation?.id,
        removedIds: changes.removedIds,
      }));
      resolveDeepLinkOrFetch([...changes.conversations, ...conversations]);
    },
    [activeConversation?.id, conversations, resolveDeepLinkOrFetch]
  );

  const handleSelectConversation = useCallback(
    (conv: Conversation) => {
      // Re-clicking the already-active conversation would clear the
      // messages array, but the fetch effect in MessageThread only re-runs
      // when conversationId changes — so messages would stay empty until
      // the user navigated away and back. Bail out early instead.
      if (activeConversation?.id === conv.id) return;
      // A pending search jump belongs to the conversation it was made for.
      setJumpRequest(null);
      setActiveConversation(conv);
      setActiveContact(conv.contact ?? null);
      setMessages([]);
      // Optimistically clear the unread badge for this conv. The
      // server-side reset is fired by the unread-reset effect inside
      // MessageThread (which reads activeConversation.unread_count, not
      // the list copy — so we deliberately leave that intact below to
      // keep the effect firing), and the realtime UPDATE that comes
      // back will sync to 0 again as a no-op. Zeroing the list copy
      // here means the user sees the badge disappear the instant they
      // click instead of waiting for the round-trip — and it persists
      // even if the realtime UPDATE is dropped.
      setConversations((prev) =>
        prev.map((c) =>
          c.id === conv.id && c.unread_count > 0 ? { ...c, unread_count: 0 } : c
        )
      );
      // Record the selection on the deep-link ref BEFORE we change the
      // URL. The router.replace below flips `deepLinkConvId`, which can
      // in turn cause ConversationList to refetch and eventually call
      // handleConversationsLoaded again. Without this line, the ref
      // still points at the previous value, the auto-select block
      // sees `ref !== deepLinkConvId`, fires a second time, and
      // clobbers the messages MessageThread just fetched.
      autoSelectedForDeepLinkRef.current = conv.id;
      liveDeepLinkRef.current = null;
      // Reflect the selection in the URL so a refresh lands the user
      // back in the same thread, and so copy-paste links work. Use
      // replace() to avoid polluting browser history with every click.
      // Below lg the chat covers the list, so opening one is a step the
      // phone's back gesture can undo.
      const params = new URLSearchParams(searchParams.toString());
      params.set('c', conv.id);
      params.delete('m');
      if (!activeConversation?.id && !window.matchMedia('(min-width: 1024px)').matches) {
        pushedForRef.current = conv.id;
        // Straight to the browser: router.push() adds the step only after the server answers.
        window.history.pushState(null, '', `${basePath}?${params}`);
        return;
      }
      router.replace(`${basePath}?${params}`, { scroll: false });
    },
    [activeConversation?.id, router, searchParams, basePath]
  );

  // A01: the forward dialog lives here, not in the thread: leaving the chat (Back on a phone) neither stops a forward
  // that is sending nor hides what became of it. One that has not started goes with its chat.
  const [forwarding, setForwarding] = useState<{ messages: Message[]; onEnd: () => void; started: boolean } | null>(null);
  const handleForward = useCallback((chosen: Message[], onEnd: () => void) => setForwarding({ messages: chosen, onEnd, started: false }), []);

  // Mobile "back" — deselect the conversation so the list pane comes
  // back. Also clears the ?c= param so a refresh lands on the list
  // instead of re-opening the thread the user just backed out of.
  const clearConversation = useCallback(() => {
    setJumpRequest(null);
    setForwarding((prev) => (prev?.started ? prev : null));
    setActiveConversation(null);
    setActiveContact(null);
    setMessages([]);
    // Clearing the ref lets the deep-link auto-selector fire again if
    // the user later visits /inbox?c=<same-id> — desirable UX.
    autoSelectedForDeepLinkRef.current = null;
    liveDeepLinkRef.current = null;
    pushedForRef.current = null;
  }, []);
  const handleCloseConversation = useCallback(() => {
    const pushed = !!activeConversation?.id && pushedForRef.current === activeConversation.id;
    clearConversation();
    if (pushed) {
      router.back();
      return;
    }
    const params = new URLSearchParams(searchParams.toString());
    params.delete('c');
    params.delete('m');
    router.replace(`${basePath}${params.size ? `?${params}` : ''}`, {
      scroll: false,
    });
  }, [activeConversation?.id, clearConversation, router, searchParams, basePath]);

  useEffect(() => {
    closeConversationRef.current = handleCloseConversation;
  }, [handleCloseConversation]);

  // The phone's back gesture: the address lost ?c=, so the open chat closes too.
  useEffect(() => {
    const onPop = () => {
      if (pushedForRef.current && !new URLSearchParams(window.location.search).has('c')) clearConversation();
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, [clearConversation]);

  const handleMessagesLoaded = useCallback(
    (loaded: Message[], conversationId: string, older = false) => {
      setMessages((prev) =>
        older
          ? prependOlderMessages(prev, loaded)
          : mergeFetchedPage(prev, loaded, conversationId)
      );
    },
    []
  );

  const handleNewMessage = useCallback((msg: Message) => {
    setMessages((prev) => {
      if (prev.some((m) => m.id === msg.id)) return prev;
      return [...prev, msg];
    });
  }, []);

  const handleUpdateMessage = useCallback(
    (id: string, updates: Partial<Message>) => {
      // The member's own hiding is here before its event.
      if (updates.hidden_at) voice?.messageGone(id);
      // Their own recording was saved, also while another chat is open.
      if (updates.id) voice?.saved(id, updates.id);
      setMessages((prev) => applyMessageUpdate(prev, id, updates));
    },
    [voice]
  );

  const handleStatusChange = useCallback(
    (conversationId: string, status: ConversationStatus) => {
      // v3.0-a: archived ends when a chat is reopened, and a new resolve never brings it back (isArchived).
      setConversations((prev) =>
        prev.map((c) => (c.id === conversationId ? { ...c, status, archived_at: null } : c))
      );
      // Asked of the state: another chat may have been opened while this one was saved.
      setActiveConversation((prev) => (prev?.id === conversationId ? { ...prev, status, archived_at: null } : prev));
    },
    []
  );

  const handleAssignChange = useCallback(
    (conversationId: string, assignedAgentId: string | null) => {
      setConversations((prev) =>
        prev.map((c) =>
          c.id === conversationId
            ? { ...c, assigned_agent_id: assignedAgentId ?? undefined }
            : c
        )
      );
      setActiveConversation((prev) =>
        prev?.id === conversationId
          ? { ...prev, assigned_agent_id: assignedAgentId ?? undefined }
          : prev
      );
    },
    []
  );

  // The contact changed (contact panel edits, block / unblock in the thread).
  const handleContactUpdated = useCallback((updated: Contact) => {
    setActiveContact((previous) => (previous?.id === updated.id ? updated : previous));
    setConversations((previous) =>
      previous.map((item) =>
        item.contact_id === updated.id ? { ...item, contact: { ...item.contact, ...updated } } : item
      )
    );
  }, []);

  // A field of a conversation changed in the thread (automation paused or resumed).
  const handleConversationPatch = useCallback((conversationId: string, patch: Partial<Conversation>) => {
    setConversations((prev) => prev.map((c) => (c.id === conversationId ? { ...c, ...patch } : c)));
    setActiveConversation((prev) => (prev && prev.id === conversationId ? { ...prev, ...patch } : prev));
    if (patch.spam_at === undefined) return;
    // Marked as spam, or taken out of it: the chat leaves the view it was in and stays open.
    if (leavesList(Boolean(patch.spam_at), new URLSearchParams(listStateRef.current.params).get('filter'))) setConversations((prev) => prev.filter((c) => c.id !== conversationId));
    else hydrateConversation(conversationId);
  }, [hydrateConversation]);

  // Marked unread from the thread: it shows unread in the list, and the chat
  // closes (an open chat would read itself straight away).
  const markUnreadInList = useCallback((conversationId: string, unread: boolean) => {
    setConversations((prev) =>
      prev.map((c) => (c.id === conversationId
        // A01: read for the team is read for the member too (the server clears their own mark).
        ? { ...c, unread_count: unread ? Math.max(1, c.unread_count) : 0, ...(!unread && c.unread_for_me ? { unread_for_me: false } : {}) }
        : c))
    );
  }, []);

  // A01: the member's own mute and unread mark, and their starred messages over all chats.
  const { key: ownKey, ids: mutedIds, set: setMuted, reload: reloadMuted } = useMutedChats(resyncToken + goneRevision);
  const [starredOpen, setStarredOpen] = useState(false);
  const listTools: ListTools | undefined = useMemo(
    () => (chatToolsOn ? { mutedIds, onBulkMuted: reloadMuted, onOpenStarred: () => setStarredOpen(true) } : undefined),
    [chatToolsOn, mutedIds, reloadMuted]
  );
  const setOwnUnread = useCallback(async (conversationId: string, unread: boolean) => {
    if (!ownKey) throw new Error('unread for me');
    await saveOwnUnread(ownKey, conversationId, unread);
    setConversations((prev) => withOwnUnread(prev, conversationId, unread));
  }, [ownKey]);
  // The same mark set or cleared in another tab, at once.
  useEffect(() => {
    if (!ownKey) return;
    return onOwnUnread(ownKey, (conversationId, unread) => {
      setConversations((prev) => withOwnUnread(prev, conversationId, unread));
      if (listFiltered()) hydrateConversation(conversationId);
    });
  }, [ownKey, hydrateConversation]);
  // On another device: nothing tells of it, so each resync checks the marked rows again (at most 100, one request).
  const lastMarksSyncRef = useRef(resyncToken);
  useEffect(() => {
    if (lastMarksSyncRef.current === resyncToken) return;
    lastMarksSyncRef.current = resyncToken;
    if (chatToolsOn) ownUnreadIdsRef.current.slice(0, 100).forEach(hydrateConversation);
  }, [resyncToken, chatToolsOn, hydrateConversation]);
  // An opened chat (click, link, search hit) loses the member's own mark, a viewer's too. Asked every time: the mark may
  // come from another device, and a chat opened by a link does not say whether it has one.
  useEffect(() => {
    if (ownKey && activeConversationId) void setOwnUnread(activeConversationId, false).catch(() => undefined);
  }, [ownKey, activeConversationId, setOwnUnread]);

  // Message search: picking a hit opens its conversation (loading it when the
  // list doesn't hold it) and asks the thread to scroll to the message.
  const [searchOpen, setSearchOpen] = useState(false);
  // What the header's search box held when "Search in messages" was picked.
  const [searchSeed, setSearchSeed] = useState('');
  const handleOpenSearchResult = useCallback(
    async (conversationId: string, messageId?: string) => {
      setSearchOpen(false);
      setStarredOpen(false);
      let conv = conversations.find((c) => c.id === conversationId) ?? null;
      if (!conv) {
        const { data, error } = await createClient()
          .from('conversations')
          .select(CONVERSATION_SELECT)
          .eq('id', conversationId)
          .maybeSingle();
        if (error || !data) {
          toast.error(t('openConversationFailed'));
          return;
        }
        const fetched = normalizeConversation(data);
        if (!inScope(scope, fetched)) {
          // A hit in another channel's conversation opens it in that channel's inbox.
          const path = conversationInboxPath(conversationChannelOf(fetched), enabledChannels ?? [], fetched.id);
          router.push(chatToolsOn && messageId ? `${path}&m=${encodeURIComponent(messageId)}` : path);
          return;
        }
        conv = fetched;
        setConversations((prev) =>
          prev.some((c) => c.id === fetched.id) ? prev : [fetched, ...prev]
        );
      }
      handleSelectConversation(conv);
      // A person, a note or a ticket (A03): the chat itself, at its newest message.
      if (!messageId) return;
      // Set after selecting (which clears any earlier request). The nonce
      // only ever grows, so picking the same hit again still re-jumps.
      jumpNonceRef.current += 1;
      setJumpRequest({ conversationId, messageId, nonce: jumpNonceRef.current });
    },
    [conversations, handleSelectConversation, t, scope, router, enabledChannels, chatToolsOn]
  );

  // The New message dialog opened (or started) a conversation: list and open it,
  // or go to its channel's inbox when this inbox does not show that channel.
  const handleOpenConversation = useCallback((conversation: Conversation) => {
    if (!inScope(scope, conversation)) {
      router.push(conversationInboxPath(conversationChannelOf(conversation), enabledChannels ?? [], conversation.id));
      return;
    }
    setConversations((prev) => (prev.some((c) => c.id === conversation.id) ? prev : [conversation, ...prev]));
    handleSelectConversation(conversation);
  }, [scope, router, enabledChannels, handleSelectConversation]);

  const handleMarkedUnread = useCallback((conversationId: string) => {
    markUnreadInList(conversationId, true);
    if (activeIdRef.current === conversationId) closeConversationRef.current();
  }, [markUnreadInList]);

  // A03 (205): the open chat in another tab. Its row is read again, so a chat that is gone closes its tab.
  const selectTab = (conversation: Conversation) => {
    handleSelectConversation(conversation);
    checkTabs();
  };
  const closeTab = (id: string, byKeyboard: boolean) => {
    const next = tabs.rows.find((row) => row.id === neighbourTab(tabs.rows.map((one) => one.id), id));
    removeTab(id);
    if (activeConversation?.id === id) {
      if (next) selectTab(next);
      else handleCloseConversation();
    }
    if (byKeyboard) requestAnimationFrame(() => document.querySelector<HTMLElement>(next ? `[data-chat-tab="${next.id}"] [data-chat-tab-open]` : '.studio-conversation-list [data-conversation-id]')?.focus());
  };

  // A04 (229): the one window that asks why a chat is closed.
  const { closing, window: closeReasonWindow } = useChatClosing(canSendMessages && features?.close_reasons === true, activeConversation?.id ?? null);

  // A row's right-click menu.
  const handleRowAction = useCallback(async (conversation: Conversation, action: RowAction) => {
    if (action === 'preview') {
      setPreviewed(conversation);
      return;
    }
    if (action === 'open-tab') {
      if (addTab(conversation)) handleSelectConversation(conversation);
      else toast.error(tTabs('limit', { count: TABS_MAX }));
      return;
    }
    try {
      if (action === 'mute' || action === 'unmute') {
        if (!(await setMuted(conversation.id, action === 'mute'))) throw new Error('mute');
        toast.success(tTools(action === 'mute' ? 'list.mutedDone' : 'list.unmutedDone'));
        return;
      }
      const ownRead = action === 'read' && readsOwnOnly(conversation, canSendMessages);
      if (action === 'unread-for-me' || ownRead) {
        await setOwnUnread(conversation.id, !ownRead);
        // An open chat is being read: marked unread, it closes, as with the team's mark.
        if (!ownRead && activeIdRef.current === conversation.id) closeConversationRef.current();
        if (listFiltered()) hydrateConversation(conversation.id);
        toast.success(ownRead ? tRow('markedRead') : tTools('list.unreadMark'));
        return;
      }
      if (action === 'read' || action === 'unread') {
        const res = await authFetch(`/api/conversations/${encodeURIComponent(conversation.id)}/unread`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ unread: action === 'unread' }),
        });
        if (!res.ok) throw new Error('unread');
        markUnreadInList(conversation.id, action === 'unread');
        if (action === 'unread' && activeIdRef.current === conversation.id) closeConversationRef.current();
        toast.success(action === 'unread' ? tRow('markedUnread') : tRow('markedRead'));
        return;
      }
      if (action === 'assign-me') {
        if (!user?.id || conversation.assigned_agent_id === user.id) return;
        if (!(await saveConversation(conversation.id, { assigned_agent_id: user.id }))) throw new Error('assign');
        handleAssignChange(conversation.id, user.id);
        toast.success(tRow('assignedToYou'));
        return;
      }
      if (action === 'archive' || action === 'unarchive') {
        const result = await archiveConversation(conversation.id, action === 'archive');
        if (!result.ok) {
          toast.error(result.code === 'not_resolved' ? tResolve('notResolved') : tResolve('archiveFailed'));
          return;
        }
        handleConversationPatch(conversation.id, { archived_at: result.archivedAt, ...(result.archived ? { unread_count: 0 } : {}) });
        // The chat leaves the view it was in and, when open, stays open.
        if (leavesArchiveList(result.archived, new URLSearchParams(listStateRef.current.params).get('filter')))
          setConversations((prev) => prev.filter((c) => c.id !== conversation.id));
        toast.success(tResolve(result.archived ? 'archived' : 'unarchived'));
        return;
      }
      // v3.0-a: with a resolve switch on, the server closes the chat and runs what follows (handback, summary note).
      if (action === 'close') {
        await closing.close({ name: rowName(conversation, tList), back: `button[data-conversation-id="${conversation.id}"]` }, async (reasonId) => {
          const answer = await closeConversation(conversation.id, reasonId, features);
          if (!answer.ok) {
            if (answer.result === 'failed') toast.error(tRow('failed'));
            return answer.result;
          }
          handleStatusChange(conversation.id, 'closed');
          if (answer.handedBack) handleConversationPatch(conversation.id, answer.conversation);
          toast.success(answer.handedBack ? tResolve('handedBack') : tRow('closed'));
          return 'done';
        });
        return;
      }
      if (!(await saveConversation(conversation.id, { status: 'open' }))) throw new Error('status');
      handleStatusChange(conversation.id, 'open');
      toast.success(tRow('reopened'));
    } catch {
      toast.error(tRow('failed'));
    }
  }, [markUnreadInList, user?.id, handleAssignChange, handleStatusChange, handleConversationPatch, features, closing, tList, tRow, tResolve, tTools, canSendMessages, setMuted, setOwnUnread, hydrateConversation, addTab, handleSelectConversation, tTabs]);

  // The keys call what the buttons call: Resolve, the assign menu and Reply of the thread, and the row menu's own actions.
  const threadActions = useRef<ThreadActions>(null);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  useInboxShortcuts(findTools && inboxLayout.shortcuts && canSendMessages, {
    resolve: () => threadActions.current?.toggleResolved(),
    assign: () => threadActions.current?.openAssign(),
    assignMe: () => {
      if (activeConversation) void handleRowAction(activeConversation, 'assign-me');
    },
    reply: () => threadActions.current?.writeReply(),
    preview: () => {
      const rowOf = (el: Element | null) => el?.closest('[data-conversation-id]')?.getAttribute('data-conversation-id') ?? null;
      const id = previewTarget(rowOf(document.activeElement), rowOf(document.querySelector('[data-conversation-id]:hover')), activeConversationId);
      const target = conversations.find((c) => c.id === id) ?? (id === activeConversationId ? activeConversation : null);
      if (target) void handleRowAction(target, 'preview');
    },
    help: () => setShortcutsOpen(true),
  });

  // On mobile (<lg) we show a SINGLE pane — either the list or the
  // thread — rather than cramming both side-by-side. Selecting a
  // conversation slides the thread in; the thread's back button pops
  // it back to the list. On lg+ both panes render side-by-side as
  // before, unchanged.
  const hasActiveConv = !!activeConversation;
  const tabsShown = findTools && wideTabs && tabIds.length > 0;
  // The newest state of the previewed chat, while the list has it.
  const previewRow = previewed && (conversations.find((c) => c.id === previewed.id) ?? previewed);
  // Desktop: the list renders its folder rail and toolbar into these (ManyChat's placement).
  const [railSlot, setRailSlot] = useState<HTMLDivElement | null>(null);
  const [toolbarSlot, setToolbarSlot] = useState<HTMLDivElement | null>(null);
  // Each channel's banners show only in its own inbox (the channel layout
  // leaves the slim channel banner to this page).
  const instagramBanners = scope === 'instagram' ? instagramBannerRows(instagramAccounts, conversations) : [];
  const statusBanners = channelStatusBanners(scope, workspaceChannels?.channels, {
    whatsappBannerShown: whatsappConnected === false,
    instagramBannersShown: instagramBanners.length > 0,
  });
  // One banner at a time (InboxBanners): blocked first (no connected number, an
  // Instagram account that cannot send), then needs attention, then set-up hints.
  const bannerRows: InboxBannerRow[] = [
    ...statusBanners.map((state): InboxBannerRow => ({
      key: `channel-${state.channel}`,
      rank: state.state === 'attention' ? 1 : 2,
      render: (trailing) => (
        <div className="flex flex-wrap items-center justify-center border-b border-amber-500/20 bg-amber-500/10 pe-2 [&>div]:mb-0 [&>div]:rounded-none [&>div]:border-0 [&>div]:bg-transparent">
          <ChannelStatusBanner state={state} />
          {trailing}
        </div>
      ),
    })),
    // WhatsApp connection banner: in the flex column, not absolute, so it
    // pushes the panels down instead of overlapping them.
    ...(scope === 'whatsapp' && whatsappConnected === false
      ? [{
          key: 'whatsapp-not-connected',
          rank: 0,
          render: (trailing) => (
            <div className="flex flex-wrap items-center justify-center gap-x-2 gap-y-1 border-b border-amber-500/20 bg-amber-500/10 px-4 py-2">
              <WifiOff className="h-4 w-4 shrink-0 text-amber-700 dark:text-amber-400" aria-hidden />
              <p className="min-w-0 text-xs text-amber-700 dark:text-amber-400">
                {t('whatsappNotConnected')}
              </p>
              {trailing}
            </div>
          ),
        } satisfies InboxBannerRow]
      : []),
    // Messenger has no inbox of its own: its chats, and so its broken Pages, are in the All view. The sentence sends members to an admin.
    ...(scope === 'all' ? messengerBannerRows(messengerPages, conversations) : []).map((row): InboxBannerRow => ({
      key: `messenger-${row.id}`,
      rank: 0,
      render: (trailing) => (
        <div
          data-messenger-banner={row.problem}
          className="flex flex-wrap items-center justify-center gap-x-2 gap-y-1 border-b border-amber-500/20 bg-amber-500/10 px-4 py-2"
        >
          <ChannelGlyph channel="messenger" className="size-4 shrink-0" />
          {/* On a phone the sentence keeps the glyph (1rem and the gap) on its first line; the link goes below. */}
          <p className="min-w-0 text-xs text-amber-700 max-sm:basis-[calc(100%-1.5rem)] dark:text-amber-400">
            <Bdi>{row.label}</Bdi>: {tMessenger(`failure.${row.problem}`)}
          </p>
          {canEditSettings && (
            <Link
              href="/settings?tab=messenger"
              className="text-xs font-medium text-amber-800 underline-offset-2 hover:underline dark:text-amber-300"
            >
              {tMessenger('openSettings')}
            </Link>
          )}
          {trailing}
        </div>
      ),
    })),
    ...instagramBanners.map((row): InboxBannerRow => ({
      key: `instagram-${row.id}`,
      rank: 0,
      render: (trailing) => (
        <div
          data-instagram-banner={row.kind}
          className="flex flex-wrap items-center justify-center gap-x-2 gap-y-1 border-b border-amber-500/20 bg-amber-500/10 px-4 py-2"
        >
          <Camera className="h-4 w-4 shrink-0 text-amber-700 dark:text-amber-400" aria-hidden />
          <p className="min-w-0 text-xs text-amber-700 dark:text-amber-400">
            {tChannel(row.kind === 'disconnected' ? 'accountDisconnected' : 'reconnectNeeded')}
            {row.username ? ` (@${row.username})` : ''}
          </p>
          <Link
            href={channelSettingsPath('instagram')}
            className="text-xs font-medium text-amber-800 underline-offset-2 hover:underline dark:text-amber-300"
          >
            {tChannel('openSettings')}
          </Link>
          {trailing}
        </div>
      ),
    })),
  ];

  return (
    <VoicePlayerProvider value={voice}>
    <div
      data-inbox-scope={scope}
      data-support-area="inbox.page"
      className="studio-inbox bg-card -m-4 flex h-[calc(100dvh-3.5rem)] flex-col overflow-hidden sm:-m-6"
    >
      <InboxBanners rows={bannerRows} />

      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        {/* Folder rail (xl+), filled by the list. */}
        <div ref={setRailSlot} data-inbox-rail-slot className="hidden h-full shrink-0 xl:flex" />
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {/* One toolbar across the list and the chat (lg+), filled by the list. */}
        <div ref={setToolbarSlot} data-inbox-toolbar-slot className="hidden shrink-0 lg:block" />
        {voice && (
          <VoicePlayerBar
            player={voice}
            conversations={conversations}
            activeConversation={activeConversation}
            nameOf={(conversation) => rowName(conversation, tList)}
            onOpen={(conversationId, messageId) => void handleOpenSearchResult(conversationId, messageId)}
          />
        )}
        <div className="relative flex min-h-0 flex-1 overflow-hidden">
        {/* Left panel: Conversation list.
            Hidden on mobile when a conversation is selected so the
            thread can occupy the full width. Always visible on lg+. */}
        <div
          className={cn(
            // min-w-0: a long contact name must truncate, not widen the column past the screen.
            'flex h-full min-w-0 flex-1 lg:flex-none',
            hasActiveConv ? 'hidden lg:flex' : 'flex'
          )}
          data-support-area="inbox.conversation-list"
        >
          <ConversationList
            busyIds={collision ? presence.busy : undefined}
            activeConversationId={activeConversation?.id ?? null}
            onSelect={handleSelectConversation}
            conversations={listedConversations}
            onConversationsLoaded={handleConversationsLoaded}
            onConversationsAppended={handleConversationsAppended}
            onConversationsChanged={handleConversationsChanged}
            onListState={handleListState}
            features={features}
            onFeatures={setFeatures}
            closing={closing}
            canBulk={canSendMessages}
            resyncToken={resyncToken}
            channel={scope}
            folders={folders}
            railSlot={railSlot}
            toolbarSlot={toolbarSlot}
            onNewMessage={canSendMessages ? () => setNewMessageOpen(true) : undefined}
            tools={listTools}
            onRowAction={canSendMessages || chatToolsOn ? (conversation, action) => void handleRowAction(conversation, action) : undefined}
            chatTabs={wideTabs}
            onShortcuts={canSendMessages ? () => setShortcutsOpen(true) : undefined}
            onSearchMessages={(query) => {
              setSearchSeed(query);
              setSearchOpen(true);
            }}
            headerAction={
              <Tooltip>
                <TooltipTrigger
                  delay={300}
                  onClick={() => setSearchOpen(true)}
                  aria-label={tSearch('placeholder')}
                  data-message-search
                  className="text-muted-foreground hover:bg-muted hover:text-foreground inline-flex size-8 shrink-0 pointer-coarse:size-11 items-center justify-center rounded-lg transition-colors duration-150"
                >
                  <TextSearch className="h-4 w-4" aria-hidden />
                </TooltipTrigger>
                <TooltipContent side="bottom">{tSearch('placeholder')}</TooltipContent>
              </Tooltip>
            }
          />
        </div>

        {/* Center panel: Message thread.
            Hidden on mobile when no conversation is selected so the
            list can occupy the full width. Always visible on lg+
            (shows its own empty-state if no thread is picked yet).

            `min-w-0` is load-bearing: without it, a single wide piece
            of content inside the thread (long quote preview, very
            long URL in a message body) forces the flex child past
            its share and pushes the contact-sidebar panel off-screen
            on the right. Issue #165. */}
        <div
          // Below lg an open chat fills the screen: the app bar steps aside (studio.css).
          data-mobile-thread={hasActiveConv ? '' : undefined}
          className={cn(
            'flex h-full min-w-0 flex-1 lg:flex',
            hasActiveConv ? 'flex' : 'hidden lg:flex',
            tabsShown && 'flex-col [&>:last-child]:min-h-0'
          )}
          data-support-area="inbox.thread"
        >
          {tabsShown && (
            <ChatTabStrip rows={tabs.rows} activeId={activeConversationId} showChannel={scope === 'all'} nameOf={(conversation) => rowName(conversation, tList)} onSelect={selectTab} onClose={closeTab} />
          )}
          <MessageThread
            collision={threadCollision}
            conversation={activeConversation}
            contact={activeContact}
            messages={messages}
            onMessagesLoaded={handleMessagesLoaded}
            onNewMessage={handleNewMessage}
            onUpdateMessage={handleUpdateMessage}
            onStatusChange={handleStatusChange}
            onAssignChange={handleAssignChange}
            onBack={handleCloseConversation}
            resyncToken={resyncToken}
            contactPanelOpen={panelShown}
            onToggleContactPanel={handleToggleContactPanel}
            jumpRequest={jumpRequestFor(wantedJump, activeConversation?.id)}
            onJump={forgetLinkMessage}
            instagramHumanAgent={instagramHumanAgent}
            onMarkedUnread={handleMarkedUnread}
            muted={activeConversation ? mutedIds.has(activeConversation.id) : false}
            onOwnAction={activeConversation ? (action) => void handleRowAction(activeConversation, action) : undefined}
            onForward={handleForward}
            goneRevision={goneRevision}
            clearedRevision={clearedRevision}
            onContactUpdated={handleContactUpdated}
            onConversationPatch={handleConversationPatch}
            features={features}
            closing={closing}
            onStartNew={canSendMessages ? () => setNewMessageOpen(true) : undefined}
            folders={folders}
            typedTexts={findTools ? typedTexts : undefined}
            actionsRef={threadActions}
            banner={<CrmProposalBanner items={crmProposals.items} onReview={reviewCrmProposals} />}
          />
        </div>
        </div>
        </div>

        {/* Right panel: Contact sidebar. A side column from 1366px (the agent can
            hide it, #258); below that a slide-over above the thread, closed by its
            own collapse button, a click outside or Escape. */}
        {panelShown && !widePanel && (
          <button
            type="button"
            aria-label={tThread('hideContactPanel')}
            onClick={() => setOverlayFor(null)}
            className="absolute inset-0 z-20 bg-black/25"
          />
        )}
        {panelShown && (widePanel || activeConversation) && (
          <div
            ref={overlayRef}
            data-contact-panel={widePanel ? 'column' : 'overlay'}
            {...(widePanel
              ? {}
              : { role: 'dialog', 'aria-modal': true, 'aria-label': tSidebar('contactDetails'), tabIndex: -1 })}
            className={cn(
              !widePanel && 'outline-none',
              widePanel
                ? 'shrink-0'
                : 'absolute inset-y-0 end-0 z-30 flex w-full max-w-[300px] shadow-2xl [&>aside]:w-full'
            )}
          >
            <ContactSidebar
              key={activeContact?.id}
              contact={activeContact}
              conversationId={activeConversation?.id}
              lastMessageAt={activeConversation?.last_message_at ?? null}
              channel={conversationChannel(activeConversation)}
              onAccount={activeConversation}
              folders={folders}
              topics={features?.inbox_rules === true}
              onCollapse={handleToggleContactPanel}
              change={panelChange}
              crmProposals={crmProposals}
              handlingKey={`${activeConversation?.assigned_agent_id ?? ''}:${activeConversation?.status ?? ''}`}
              onUpdated={handleContactUpdated}
              botPaused={activeConversation?.bot_paused ?? false}
              pauseKey={`${activeConversation?.id ?? ''}:${activeConversation?.updated_at ?? ''}:${activeConversation?.bot_paused ?? ''}:${(activeConversation as { bot_paused_until?: string | null } | null)?.bot_paused_until ?? ''}`}
            />
          </div>
        )}
      </div>

      <NewMessageDialog
        open={newMessageOpen}
        onOpenChange={(next) => {
          setNewMessageOpen(next);
          if (!next) setComposeDigits(null);
        }}
        channels={(scope === 'all' ? (enabledChannels?.length ? enabledChannels : ['whatsapp']) : [scope]) as ('whatsapp' | 'instagram')[]}
        onOpen={handleOpenConversation}
        initialSearch={composeDigits ?? undefined}
        notice={composeDigits ? tNew('noChatYet') : undefined}
      />

      {forwarding && (
        <ForwardDialog
          messages={forwarding.messages}
          onStart={() => setForwarding((prev) => prev && { ...prev, started: true })}
          onClose={(started) => {
            setForwarding(null);
            if (started) forwarding.onEnd();
          }}
        />
      )}
      {chatToolsOn && (
        <StarredDialog
          open={starredOpen}
          revision={goneRevision}
          onOpenChange={setStarredOpen}
          onOpenMessage={(conversationId, messageId) => void handleOpenSearchResult(conversationId, messageId)}
        />
      )}

      {closeReasonWindow}

      {findTools && (
        <>
          <ShortcutHelp open={shortcutsOpen} onOpenChange={setShortcutsOpen} layout={inboxLayout} />
          <ChatPreview
            conversation={previewRow}
            name={previewRow ? rowName(previewRow, tList) : ''}
            revision={previewRevision + resyncToken}
            humanAgent={instagramHumanAgent}
            canReply={canSendMessages}
            onClose={() => setPreviewed(null)}
            onOpenChat={(text) => {
              setPreviewed(null);
              if (!previewRow) return;
              // What was typed in the preview goes along, but never over what already waits in the chat.
              const waiting = typedTexts.get(previewRow.id);
              if (text.trim() && !waiting?.text) {
                if (activeIdRef.current === previewRow.id) threadActions.current?.writeReply(text);
                else typedTexts.set(previewRow.id, { ...waiting, text, note: false });
              }
              handleSelectConversation(previewRow);
            }}
          />
        </>
      )}

      <Dialog open={searchOpen} onOpenChange={setSearchOpen}>
        {/* Spotlight-style: anchored near the top so it does not jump as results come in. */}
        <DialogContent
          showCloseButton={false}
          className="top-[12vh] flex max-h-[76vh]! translate-y-0 flex-col gap-0 overflow-hidden! p-0 sm:max-w-[52rem]"
        >
          <DialogTitle className="sr-only">{tSearch('placeholder')}</DialogTitle>
          <div className="min-h-0 flex-1" data-support-area="inbox.search">
            <InboxSearch
              key={searchSeed}
              initialQuery={searchSeed}
              onOpen={(conversationId, messageId) =>
                void handleOpenSearchResult(conversationId, messageId)
              }
              onOpenChat={workspaceChannels?.findTools === true ? (conversationId) => void handleOpenSearchResult(conversationId) : undefined}
            />
          </div>
        </DialogContent>
      </Dialog>
    </div>
    </VoicePlayerProvider>
  );
}

/** The chat P shows: the row with the focus, else the one under the pointer, else the open chat. */
export function previewTarget(focused: string | null, hovered: string | null, open: string | null): string | null {
  return (focused !== open ? focused : null) ?? hovered ?? open;
}

/** One banner per Facebook Page that nobody can answer from: it needs reconnecting, or it is disconnected while its chats are still listed. */
export function messengerBannerRows(pages: MessengerPageOption[], conversations: Pick<Conversation, 'messenger_page_id'>[]): { id: string; label: string; problem: MessengerPageProblem }[] {
  return pages.flatMap((page) => {
    const problem = messengerPageProblem(page.status);
    return problem && (page.status !== 'disconnected' || conversations.some((c) => c.messenger_page_id === page.id)) ? [{ id: page.id, label: page.label, problem }] : [];
  });
}

interface InstagramBannerAccount {
  id: string;
  username: string | null;
  status: 'active' | 'token_invalid' | 'permission_missing' | 'disconnected';
  missingScopes?: { dm?: string[] };
}

interface InstagramBannerRow {
  id: string;
  username: string | null;
  kind: 'reconnect' | 'disconnected';
}

interface InstagramStatusBody {
  enabled?: boolean;
  humanAgentEnabled?: boolean;
  accounts?: InstagramBannerAccount[];
}

/**
 * One banner per Instagram account staff must act on: token invalid or DM
 * permission missing ("reconnect needed"), or disconnected while its
 * conversations are still listed (sends there are refused).
 */
function instagramBannerRows(
  accounts: InstagramBannerAccount[],
  conversations: Conversation[]
): InstagramBannerRow[] {
  if (accounts.length === 0) return [];
  const listed = new Set(
    conversations
      .filter((c) => conversationChannel(c) === 'instagram' && c.instagram_account_id)
      .map((c) => c.instagram_account_id as string)
  );
  return accounts.flatMap((account): InstagramBannerRow[] => {
    if (account.status === 'token_invalid' || (account.status === 'permission_missing' && (account.missingScopes?.dm?.length ?? 0) > 0))
      return [{ id: account.id, username: account.username, kind: 'reconnect' }];
    if (account.status === 'disconnected' && listed.has(account.id))
      return [{ id: account.id, username: account.username, kind: 'disconnected' }];
    return [];
  });
}
