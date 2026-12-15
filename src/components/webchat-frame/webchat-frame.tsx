'use client';

/**
 * The website chat frame (v1.2-w4), served at /widget/frame/<key> inside the loader's iframe on the
 * app's own origin. It trusts only its real parent window on an allowed domain (parent-bridge.ts),
 * opens a visitor session from the parent's path and utm values, sends with a client_message_id that
 * is reused on every retry (the server de-duplicates, so a retry never doubles a message), and polls
 * only while a token exists and the page is visible. Preview mode (?preview=1, Settings) shows a sample
 * conversation and makes no request, writes no storage and posts no message. Nothing here logs.
 */
import { useCallback, useEffect, useMemo, useReducer, useRef, useState, type Ref } from 'react';
import { useTranslations } from 'next-intl';
import { AwayNotice } from './away-notice';
import { chatReducer, cursorOf, initialChat, unreadCount, type ChatItem } from './chat-state';
import { Composer } from './composer';
import { FrameHeader } from './frame-header';
import { MessageList } from './message-list';
import { createApi, newClientMessageId, parseServerMessages } from './api-client';
import { createParentBridge, pageUrlFor, parentOriginFromHash, type ParentBridge } from './parent-bridge';
import { createTokenStore } from './token-store';
import type { ParentMessage } from '@/lib/webchat/widget-protocol';

export interface WebchatFrameProps {
  widgetKey: string;
  maxLength: number;
  pollOpenMs: number;
  pollClosedMs: number;
  away: boolean;
  allowedDomains: string[];
  preview?: boolean;
}

const SEND_RETRIES = 3;
const DEFAULT_RETRY_MS = 2000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The frame's look, without any network or window wiring (also what the tests render). */
export function ChatView({ items, away, unavailable, maxLength, onClose, onSend, onRetry, composerRef }: {
  items: ChatItem[]; away: boolean; unavailable?: boolean; maxLength: number;
  onClose?: () => void; onSend(text: string, website: string): void; onRetry?: (clientId: string) => void;
  composerRef?: Ref<HTMLTextAreaElement>;
}) {
  const t = useTranslations('WebchatWidget');
  return (
    <div className="flex h-dvh min-w-[300px] flex-col bg-background text-foreground [font-family:-apple-system,BlinkMacSystemFont,'Segoe_UI',Roboto,sans-serif]"
      data-testid="webchat-frame">
      <FrameHeader onClose={onClose} />
      {unavailable ? (
        <p role="status" className="m-auto px-6 text-center text-sm text-muted-foreground" data-testid="webchat-unavailable">{t('unavailable')}</p>
      ) : (
        <>
          {away && <AwayNotice />}
          <MessageList items={items} onRetry={onRetry} />
          <Composer ref={composerRef} maxLength={maxLength} onSend={onSend} />
        </>
      )}
      <p className="pb-2 text-center text-[11px] text-muted-foreground">{t('poweredBy')}</p>
    </div>
  );
}

function PreviewFrame({ maxLength, away }: { maxLength: number; away: boolean }) {
  const t = useTranslations('WebchatWidget');
  const [items, setItems] = useState<ChatItem[]>(() => [
    { id: 'p1', clientId: null, from: 'visitor', text: t('previewSample1'), at: '1', state: 'sent' },
    { id: 'p2', clientId: null, from: 'team', text: t('previewSample2'), at: '2', state: 'sent' },
  ]);
  return (
    <ChatView items={items} away={away} maxLength={maxLength}
      onSend={(text) => setItems((current) => [...current, { id: `p${current.length + 1}`, clientId: null, from: 'visitor', text, at: String(current.length + 1), state: 'sent' }])} />
  );
}

export function WebchatFrame(props: WebchatFrameProps) {
  if (props.preview) return <PreviewFrame maxLength={props.maxLength} away={props.away} />;
  return <LiveFrame {...props} />;
}

function LiveFrame({ widgetKey, maxLength, pollOpenMs, pollClosedMs, away: initialAway, allowedDomains }: WebchatFrameProps) {
  const tokens = useMemo(() => createTokenStore(widgetKey), [widgetKey]);
  const [chat, dispatch] = useReducer(chatReducer, undefined, () => initialChat(tokens.readAt()));
  const [unavailable, setUnavailable] = useState(false);
  const [away, setAway] = useState(initialAway);
  const [hasToken, setHasToken] = useState(false);
  const [visible, setVisible] = useState(true);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const bridgeRef = useRef<ParentBridge | null>(null);
  const initRef = useRef<Extract<ParentMessage, { type: 'init' }> | null>(null);
  const originRef = useRef<string | null>(null);
  const chatRef = useRef(chat);
  useEffect(() => { chatRef.current = chat; }, [chat]);
  const sessionBusy = useRef<Promise<void> | null>(null);
  const sentOnce = useRef(false);

  const api = useMemo(() => createApi(widgetKey, () => tokens.get()), [widgetKey, tokens]);

  const goUnavailable = useCallback(() => {
    setUnavailable(true);
    bridgeRef.current?.post({ type: 'unavailable' });
  }, []);

  const openSession = useCallback((): Promise<void> => {
    if (sessionBusy.current) return sessionBusy.current;
    const run = async () => {
      const init = initRef.current;
      const origin = originRef.current;
      if (!init || !origin) return;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const result = await api.session({ page_url: pageUrlFor(origin, init), referrer: init.referrer, website: '' });
        if (result.status === 201 && typeof result.body?.visitor_token === 'string') {
          tokens.set(result.body.visitor_token);
          setHasToken(true);
          // A new visitor has no chat yet: the loader forgets its returning-visitor flag until the first send.
          sentOnce.current = false;
          bridgeRef.current?.post({ type: 'has_chat', value: false });
          return;
        }
        if (result.status === 200) {
          setHasToken(Boolean(tokens.get()));
          if (typeof result.body?.has_chat === 'boolean' && (result.body.has_chat || !sentOnce.current))
            bridgeRef.current?.post({ type: 'has_chat', value: result.body.has_chat });
          return;
        }
        if (result.status === 404 || (result.status === 403 && result.code === 'domain_not_allowed')) { goUnavailable(); return; }
        if (result.status === 401 && attempt === 0) { tokens.clear(); continue; }
        // 429 or a passing failure: a stored token keeps working; polling and sending go on with it.
        setHasToken(Boolean(tokens.get()));
        return;
      }
    };
    sessionBusy.current = run().finally(() => { sessionBusy.current = null; });
    return sessionBusy.current;
  }, [api, tokens, goUnavailable]);

  const markRead = useCallback(() => { void api.read(); }, [api]);

  // Parent wiring: only a valid parent origin on the allowed domains; otherwise unavailable, no request.
  useEffect(() => {
    const origin = parentOriginFromHash(window.location.hash, allowedDomains);
    if (!origin || window.parent === window) {
      // The parent origin exists only in the browser (the URL fragment), so this is known only here.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setUnavailable(true);
      return;
    }
    originRef.current = origin;
    const bridge = createParentBridge(window, origin);
    bridgeRef.current = bridge;
    const stop = bridge.listen((message) => {
      if (message.type === 'init') {
        initRef.current = message;
        void openSession();
      } else if (message.type === 'visibility') {
        dispatch({ type: message.open ? 'opened' : 'closed' });
        if (message.open) {
          composerRef.current?.focus();
          bridge.post({ type: 'unread', count: 0 });
          if (tokens.get()) markRead();
          void api.config().then((result) => { if (result.ok && typeof result.body?.away === 'boolean') setAway(result.body.away); });
        }
      }
    });
    bridge.post({ type: 'ready' });
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') bridge.post({ type: 'close' }); };
    window.addEventListener('keydown', onKey);
    return () => { stop(); window.removeEventListener('keydown', onKey); bridgeRef.current = null; };
  }, [allowedDomains, api, markRead, openSession, tokens]);

  // Pause polling while the page is hidden.
  useEffect(() => {
    const onVisibility = () => setVisible(document.visibilityState !== 'hidden');
    onVisibility();
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  // Polling: open vs closed interval, only with a token, backing off on 429.
  useEffect(() => {
    if (!hasToken || !visible || unavailable) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const tick = async () => {
      const cursor = cursorOf(chatRef.current);
      const result = await api.messages(cursor);
      if (stopped) return;
      let wait = chatRef.current.open ? pollOpenMs : pollClosedMs;
      if (result.ok) {
        const rows = parseServerMessages(result.body);
        const before = chatRef.current;
        dispatch({ type: 'polled', rows });
        if (before.open && rows.some((row) => row.from === 'team' && !before.items.some((item) => item.id === row.id))) markRead();
      } else if (result.status === 401) {
        tokens.clear();
        setHasToken(false);
        void openSession();
        return;
      } else if (result.status === 404) {
        goUnavailable();
        return;
      } else if (result.status === 400 && cursor) {
        dispatch({ type: 'cursorLost' });
      } else if (result.retryAfterMs) {
        wait = Math.max(wait, result.retryAfterMs);
      }
      timer = setTimeout(() => void tick(), wait);
    };
    void tick();
    return () => { stopped = true; if (timer) clearTimeout(timer); };
  }, [api, hasToken, visible, unavailable, chat.open, pollOpenMs, pollClosedMs, markRead, openSession, tokens, goUnavailable]);

  // Unread badge on the launcher while closed.
  const unread = unreadCount(chat);
  useEffect(() => {
    if (!chat.open) bridgeRef.current?.post({ type: 'unread', count: unread });
  }, [unread, chat.open]);

  useEffect(() => { if (chat.readAt) tokens.setReadAt(chat.readAt); }, [chat.readAt, tokens]);

  const deliver = useCallback(async (clientId: string, text: string, website: string) => {
    if (!tokens.get()) await openSession();
    for (let attempt = 0; attempt <= SEND_RETRIES; attempt += 1) {
      const result = await api.send({ text, client_message_id: clientId, website });
      if ((result.status === 201 || result.status === 200) && typeof result.body?.id === 'string') {
        dispatch({ type: 'sendOk', clientId, id: result.body.id, at: typeof result.body.at === 'string' ? result.body.at : new Date().toISOString() });
        if (!sentOnce.current) { sentOnce.current = true; bridgeRef.current?.post({ type: 'has_chat', value: true }); }
        return;
      }
      if ((result.status === 503 || result.status === 429) && attempt < SEND_RETRIES) {
        await sleep(result.retryAfterMs ?? DEFAULT_RETRY_MS);
        continue;
      }
      if (result.status === 401) { tokens.clear(); setHasToken(false); void openSession(); }
      break;
    }
    dispatch({ type: 'sendFailed', clientId });
  }, [api, openSession, tokens]);

  const send = useCallback((text: string, website: string) => {
    const clientId = newClientMessageId();
    dispatch({ type: 'queued', clientId, text, at: new Date().toISOString() });
    void deliver(clientId, text, website);
  }, [deliver]);

  const retry = useCallback((clientId: string) => {
    const item = chatRef.current.items.find((entry) => entry.clientId === clientId);
    if (!item) return;
    dispatch({ type: 'retry', clientId });
    void deliver(clientId, item.text, '');
  }, [deliver]);

  return (
    <ChatView items={chat.items} away={away} unavailable={unavailable} maxLength={maxLength} composerRef={composerRef}
      onClose={unavailable ? undefined : () => bridgeRef.current?.post({ type: 'close' })} onSend={send} onRetry={retry} />
  );
}
