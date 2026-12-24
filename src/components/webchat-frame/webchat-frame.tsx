'use client';

/**
 * The website chat frame (v1.2-w4), served at /widget/frame/<key> inside the loader's iframe on the
 * app's own origin. It trusts only its real parent window on an allowed domain (parent-bridge.ts),
 * opens a visitor session from the parent's path and utm values, sends with a client_message_id that
 * is reused on every retry (the server de-duplicates, so a retry never doubles a message), and polls
 * only while a token exists and the page is visible. Preview mode (?preview=1, Settings) shows a sample
 * conversation and makes no request, writes no storage and posts no message. Nothing here logs.
 *
 * v1.2-w5: the pre-chat form (before the chat, or after the first message), starter questions, photos
 * and PDFs through their signed links (renewed by listing again), and an attach button while the widget
 * takes visitor files. What the page passes to BodhinoxChat.identify() only fills the form's inputs.
 *
 * v1.2-w6: the owner's look (theme.ts) and texts, in the language the server picked. The owner's texts are
 * plain strings. The "Powered by" line follows the server's `branded`.
 *
 * v1.5-j: a session answer's page_agent (the widget's page rule for this page) replaces the greeting and the starter
 * questions; the AI's name and avatar label its replies. Without either, the frame renders exactly as before.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, type ReactNode, type Ref } from 'react';
import { useTranslations } from 'next-intl';
import { AwayNotice } from './away-notice';
import { chatReducer, cursorOf, initialChat, unreadCount, type ChatItem } from './chat-state';
import { Composer } from './composer';
import { FrameHeader } from './frame-header';
import { MessageList } from './message-list';
import type { AiIdentity } from './message-item';
import { createApi, newClientMessageId, parseServerMessages, type ApiResult } from './api-client';
import { fileProblem, RETRY_AFTER_MS, staleFileId } from './file-link';
import { createParentBridge, pageUrlFor, parentOriginFromHash, type ParentBridge } from './parent-bridge';
import { PrechatForm, type DetailsOutcome } from './prechat-form';
import { prechatView } from './prechat-view';
import { Starters } from './starters';
import { followFrameMode, frameStyle } from './theme';
import { createTokenStore } from './token-store';
import { cn } from '@/lib/utils';
import { parsePageAgent, type PublicPageAgent } from '@/lib/webchat/agent-rules';
import type { PublicAppearance } from '@/lib/webchat/appearance';
import type { PublicPrechat } from '@/lib/webchat/prechat';
import type { ParentMessage, WidgetIdentity } from '@/lib/webchat/widget-protocol';

export interface WebchatFrameProps {
  widgetKey: string;
  maxLength: number;
  pollOpenMs: number;
  pollClosedMs: number;
  away: boolean;
  allowedDomains: string[];
  prechat: PublicPrechat;
  /** The widget takes visitor files. */
  uploads: boolean;
  appearance: PublicAppearance;
  preview?: boolean;
  /** v1.5-j: the AI's name and avatar (live frame, WEBCHAT_AI_ENABLED and the widget's AI replies on); null otherwise. */
  ai?: AiIdentity | null;
}

const SEND_RETRIES = 3;
const DEFAULT_RETRY_MS = 2000;
/** A form is not left spinning longer than this; the visitor can press the button again. */
const DETAILS_WAIT_MAX_MS = 10_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * v1.5-j: the page rule's starters replace the form's starters and its greeting replaces the look's greeting (shown even
 * when the owner switched the greeting off); without a page agent both are returned unchanged.
 */
export function withPageAgent(prechat: PublicPrechat, appearance: PublicAppearance, pageAgent: PublicPageAgent | null):
  { prechat: PublicPrechat; look: PublicAppearance } {
  return {
    prechat: pageAgent?.starters.length ? { ...prechat, starters: pageAgent.starters } : prechat,
    look: pageAgent?.greeting ? { ...appearance, greeting: { on: true, text: pageAgent.greeting } } : appearance,
  };
}

/** The frame's look, without any network or window wiring (also what the tests render). */
export function ChatView({ items, away, look, unavailable, maxLength, onClose, onSend, onRetry, onAttach, onRenewFile,
  composerRef, gate, card, starters, notice, className, ai }: {
  items: ChatItem[]; away: boolean; look: PublicAppearance; unavailable?: boolean; maxLength: number;
  onClose?: () => void; onSend(text: string, website: string): void; onRetry?: (clientId: string) => void;
  onAttach?: (file: File) => void; onRenewFile?: (id: string) => Promise<string | null>;
  composerRef?: Ref<HTMLTextAreaElement>;
  /** Replaces the conversation and the message box (the form before the chat). */
  gate?: ReactNode;
  /** Under the conversation (the form after the first message). */
  card?: ReactNode;
  starters?: ReactNode;
  notice?: string | null;
  /** The Settings preview gives it a fixed height. */
  className?: string;
  /** v1.5-j: the AI's name and avatar on its replies. */
  ai?: AiIdentity | null;
}) {
  const t = useTranslations('WebchatWidget');
  return (
    <div lang={look.locale} style={frameStyle(look)} data-testid="webchat-frame"
      className={cn("flex h-dvh min-w-[300px] flex-col bg-background text-foreground [font-family:-apple-system,BlinkMacSystemFont,'Segoe_UI',Roboto,sans-serif]", className)}>
      <FrameHeader onClose={onClose} title={look.title} avatarUrl={look.avatarUrl} />
      {unavailable ? (
        <p role="status" className="m-auto px-6 text-center text-sm text-muted-foreground" data-testid="webchat-unavailable">{t('unavailable')}</p>
      ) : (
        <>
          {away && <AwayNotice text={look.away} />}
          {gate ? <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">{gate}</div> : (
            <>
              <MessageList items={items} title={look.title} greeting={look.greeting.on ? look.greeting.text ?? t('greeting') : null}
                onRetry={onRetry} onRenewFile={onRenewFile} ai={ai} />
              {card && <div className="max-h-[60%] shrink-0 overflow-y-auto border-t border-border px-4 py-4">{card}</div>}
              {starters}
              {notice && <p role="alert" className="px-4 pb-2 text-sm text-destructive" data-testid="webchat-notice">{notice}</p>}
              <Composer ref={composerRef} maxLength={maxLength} onSend={onSend} onAttach={onAttach} />
            </>
          )}
        </>
      )}
      {look.branded && <p className="pb-2 text-center text-[11px] text-muted-foreground" data-testid="webchat-powered-by">{t('poweredBy')}</p>}
    </div>
  );
}

function PreviewFrame({ maxLength, away, prechat, uploads, appearance }: Pick<WebchatFrameProps, 'maxLength' | 'away' | 'prechat' | 'uploads' | 'appearance'>) {
  const t = useTranslations('WebchatWidget');
  const [items, setItems] = useState<ChatItem[]>(() => [
    { id: 'p1', clientId: null, from: 'visitor', text: t('previewSample1'), at: '1', state: 'sent' },
    { id: 'p2', clientId: null, from: 'team', text: t('previewSample2'), at: '2', state: 'sent' },
  ]);
  const [done, setDone] = useState(false);
  const [sent, setSent] = useState(false);
  const send = (text: string, file?: ChatItem['file']) => {
    setSent(true);
    setItems((current) => [...current, { id: `p${current.length + 1}`, clientId: null, from: 'visitor', text, at: String(current.length + 1),
      state: 'sent', ...(file ? { file } : {}) }]);
  };
  // The form goes nowhere here: its button only puts it away. The sample conversation does not hide the starters.
  const view = prechatView({ prechat, hasChat: false, done, dismissed: false, sentNow: sent, items: sent ? 1 : 0 });
  const form = <PrechatForm prechat={prechat} onSubmit={async () => { setDone(true); return 'ok'; }}
    onDismiss={prechat.mode === 'after' ? () => setDone(true) : undefined} />;
  return (
    <ChatView items={items} away={away} look={appearance} maxLength={maxLength} onSend={(text) => send(text)}
      onAttach={uploads ? (file) => { if (!fileProblem(file)) send(file.name, { url: null, name: file.name, mime: file.type }); } : undefined}
      gate={view.gate && form} card={view.card && form}
      starters={view.starters && <Starters items={prechat.starters} onPick={(text) => send(text)} />} />
  );
}

const useIsoLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

/** The whole frame document takes the look's mode (never the app's own saved one) and the visitor's language. */
function useFrameDocument({ darkMode, locale }: PublicAppearance) {
  useIsoLayoutEffect(() => followFrameMode(document.documentElement, window, darkMode), [darkMode]);
  useIsoLayoutEffect(() => { document.documentElement.lang = locale; }, [locale]);
}

export function WebchatFrame(props: WebchatFrameProps) {
  useFrameDocument(props.appearance);
  if (props.preview) return <PreviewFrame maxLength={props.maxLength} away={props.away} prechat={props.prechat} uploads={props.uploads}
    appearance={props.appearance} />;
  return <LiveFrame {...props} />;
}

function LiveFrame({ widgetKey, maxLength, pollOpenMs, pollClosedMs, away: initialAway, allowedDomains, prechat,
  uploads: initialUploads, appearance, ai = null }: WebchatFrameProps) {
  const t = useTranslations('WebchatWidget');
  const tokens = useMemo(() => createTokenStore(widgetKey), [widgetKey]);
  const [chat, dispatch] = useReducer(chatReducer, undefined, () => initialChat(tokens.readAt()));
  const [unavailable, setUnavailable] = useState(false);
  const [away, setAway] = useState(initialAway);
  const [hasToken, setHasToken] = useState(false);
  const [visible, setVisible] = useState(true);
  const [uploads, setUploads] = useState(initialUploads);
  const [notice, setNotice] = useState<string | null>(null);
  // The pre-chat form (prechat-view.ts); null = not known yet whether this returning visitor has a chat.
  const [hasChat, setHasChat] = useState<boolean | null>(null);
  const [detailsDone, setDetailsDone] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [sentNow, setSentNow] = useState(false);
  const [identity, setIdentity] = useState<WidgetIdentity | null>(null);
  // v1.5-j: the page rule's greeting and starters for this page, from the session answer.
  const [pageAgent, setPageAgent] = useState<PublicPageAgent | null>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  // Set when the visitor sends the form: the message box exists only once that is rendered.
  const focusComposer = useRef(false);
  const bridgeRef = useRef<ParentBridge | null>(null);
  const initRef = useRef<Extract<ParentMessage, { type: 'init' }> | null>(null);
  const originRef = useRef<string | null>(null);
  const chatRef = useRef(chat);
  useEffect(() => { chatRef.current = chat; }, [chat]);
  const sessionBusy = useRef<Promise<void> | null>(null);
  const sentOnce = useRef(false);
  // Picked files by client message id, until they are stored (a retry sends the same one).
  const files = useRef(new Map<string, File>());
  // When each file's link was last asked for again.
  const renewed = useRef(new Map<string, number>());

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
          setPageAgent(parsePageAgent(result.body.page_agent));
          // Clearing first also forgets that an earlier visitor sent the form.
          tokens.clear();
          tokens.set(result.body.visitor_token);
          setHasToken(true);
          setHasChat(false);
          setDetailsDone(false);
          // A new visitor has no chat yet: the loader forgets its returning-visitor flag until the first send.
          sentOnce.current = false;
          bridgeRef.current?.post({ type: 'has_chat', value: false });
          return;
        }
        if (result.status === 200) {
          setPageAgent(parsePageAgent(result.body?.page_agent));
          setHasToken(Boolean(tokens.get()));
          if (typeof result.body?.has_chat === 'boolean' && (result.body.has_chat || !sentOnce.current)) {
            setHasChat(result.body.has_chat);
            bridgeRef.current?.post({ type: 'has_chat', value: result.body.has_chat });
          } else setHasChat((known) => known ?? false);
          return;
        }
        if (result.status === 404 || (result.status === 403 && result.code === 'domain_not_allowed')) { goUnavailable(); return; }
        if (result.status === 401 && attempt === 0) { tokens.clear(); continue; }
        // 429 or a passing failure: a stored token keeps working; polling and sending go on with it.
        setHasToken(Boolean(tokens.get()));
        setHasChat((known) => known ?? false);
        return;
      }
    };
    sessionBusy.current = run().finally(() => { sessionBusy.current = null; });
    return sessionBusy.current;
  }, [api, tokens, goUnavailable]);

  // Lists the messages again from one of them, only to take fresh file links; answers that file's link.
  const renewFile = useCallback(async (id: string): Promise<string | null> => {
    const now = Date.now();
    if (now - (renewed.current.get(id) ?? -Infinity) < RETRY_AFTER_MS) return null;
    renewed.current.set(id, now);
    const result = await api.messages(id);
    if (!result.ok) return null;
    const rows = parseServerMessages(result.body);
    dispatch({ type: 'refreshed', rows });
    return rows.find((row) => row.id === id)?.file?.url ?? null;
  }, [api]);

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
    // Storage is read only in the browser; a visitor without a token has no chat.
    setDetailsDone(tokens.detailsDone());
    if (!tokens.get()) setHasChat(false);
    const bridge = createParentBridge(window, origin);
    bridgeRef.current = bridge;
    const stop = bridge.listen((message) => {
      if (message.type === 'init') {
        initRef.current = message;
        void openSession();
      } else if (message.type === 'identify') {
        setIdentity({ name: message.name, email: message.email, phone: message.phone });
      } else if (message.type === 'visibility') {
        dispatch({ type: message.open ? 'opened' : 'closed' });
        if (message.open) {
          composerRef.current?.focus();
          bridge.post({ type: 'unread', count: 0 });
          if (tokens.get()) markRead();
          void api.config().then((result) => {
            if (!result.ok) return;
            if (typeof result.body?.away === 'boolean') setAway(result.body.away);
            if (typeof result.body?.uploads?.enabled === 'boolean') setUploads(result.body.uploads.enabled);
          });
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
        const stale = before.open ? staleFileId(chatRef.current.items, Date.now(), renewed.current) : null;
        if (stale) await renewFile(stale);
        if (stopped) return;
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
  }, [api, hasToken, visible, unavailable, chat.open, pollOpenMs, pollClosedMs, markRead, openSession, renewFile, tokens, goUnavailable]);

  // Unread badge on the launcher while closed.
  const unread = unreadCount(chat);
  useEffect(() => {
    if (!chat.open) bridgeRef.current?.post({ type: 'unread', count: unread });
  }, [unread, chat.open]);

  useEffect(() => { if (chat.readAt) tokens.setReadAt(chat.readAt); }, [chat.readAt, tokens]);

  const deliver = useCallback(async (clientId: string, post: () => Promise<ApiResult<{ id?: string; at?: string }>>) => {
    if (!tokens.get()) await openSession();
    for (let attempt = 0; attempt <= SEND_RETRIES; attempt += 1) {
      const result = await post();
      if ((result.status === 201 || result.status === 200) && typeof result.body?.id === 'string') {
        dispatch({ type: 'sendOk', clientId, id: result.body.id, at: typeof result.body.at === 'string' ? result.body.at : new Date().toISOString() });
        setHasChat(true);
        setSentNow(true);
        // The stored file has a link only in the listing.
        if (files.current.delete(clientId)) void renewFile(result.body.id);
        if (!sentOnce.current) { sentOnce.current = true; bridgeRef.current?.post({ type: 'has_chat', value: true }); }
        return;
      }
      if ((result.status === 503 || result.status === 429) && attempt < SEND_RETRIES) {
        await sleep(result.retryAfterMs ?? DEFAULT_RETRY_MS);
        continue;
      }
      if (result.status === 401) { tokens.clear(); setHasToken(false); void openSession(); }
      // The server wants the form first: show it; "Try again" sends the message afterwards.
      if (result.code === 'details_required') { tokens.setDetailsDone(false); setDetailsDone(false); setHasChat(false); }
      if (result.code === 'uploads_off') { setUploads(false); setNotice(t('filesOff')); }
      if (result.code === 'unsupported_type') setNotice(t('fileType'));
      if (result.code === 'too_large' && files.current.has(clientId)) setNotice(t('fileTooLarge'));
      break;
    }
    dispatch({ type: 'sendFailed', clientId });
  }, [openSession, renewFile, t, tokens]);

  const deliverText = useCallback((clientId: string, text: string, website: string) =>
    deliver(clientId, () => api.send({ text, client_message_id: clientId, website })), [api, deliver]);
  const deliverFile = useCallback((clientId: string, file: File) =>
    deliver(clientId, () => api.upload(file, clientId)), [api, deliver]);

  const attach = useCallback((file: File) => {
    const problem = fileProblem(file);
    setNotice(problem ? t(problem) : null);
    if (problem) return;
    const clientId = newClientMessageId();
    files.current.set(clientId, file);
    dispatch({ type: 'queued', clientId, text: file.name, at: new Date().toISOString(), file: { url: null, name: file.name, mime: file.type } });
    void deliverFile(clientId, file);
  }, [deliverFile, t]);

  const submitDetails = useCallback(async (body: Record<string, unknown>): Promise<DetailsOutcome> => {
    if (!tokens.get()) await openSession();
    let reopened = false;
    for (let attempt = 0; attempt <= SEND_RETRIES; attempt += 1) {
      const result = await api.details(body);
      if (result.ok) {
        tokens.setDetailsDone(true);
        setDetailsDone(true);
        focusComposer.current = true;
        return 'ok';
      }
      if (result.status === 400) return result.code === 'consent_required' ? 'consent' : 'invalid';
      if (result.status === 401 && !reopened) { reopened = true; tokens.clear(); await openSession(); continue; }
      if (result.status === 404) { goUnavailable(); return 'failed'; }
      const wait = result.retryAfterMs ?? DEFAULT_RETRY_MS;
      if ((result.status !== 503 && result.status !== 429) || wait > DETAILS_WAIT_MAX_MS) return 'failed';
      await sleep(wait);
    }
    return 'failed';
  }, [api, goUnavailable, openSession, tokens]);

  useEffect(() => {
    if (!detailsDone || !focusComposer.current) return;
    focusComposer.current = false;
    composerRef.current?.focus();
  }, [detailsDone]);

  const send = useCallback((text: string, website: string) => {
    const clientId = newClientMessageId();
    setNotice(null);
    dispatch({ type: 'queued', clientId, text, at: new Date().toISOString() });
    void deliverText(clientId, text, website);
  }, [deliverText]);

  const retry = useCallback((clientId: string) => {
    const item = chatRef.current.items.find((entry) => entry.clientId === clientId);
    if (!item) return;
    setNotice(null);
    dispatch({ type: 'retry', clientId });
    const file = files.current.get(clientId);
    if (file) void deliverFile(clientId, file);
    else void deliverText(clientId, item.text, '');
  }, [deliverFile, deliverText]);

  const { prechat: shownPrechat, look } = withPageAgent(prechat, appearance, pageAgent);
  const view = prechatView({ prechat: shownPrechat, hasChat, done: detailsDone, dismissed, sentNow, items: chat.items.length });
  // v1.5-i: the AI's suggested replies, under its newest answer while it is the last message. A tap is an ordinary message.
  const last = chat.items[chat.items.length - 1];
  const chips = last?.from === 'team' && last.chips?.length ? last.chips : null;

  return (
    <ChatView items={chat.items} away={away} look={look} unavailable={unavailable} maxLength={maxLength} composerRef={composerRef} ai={ai}
      onClose={unavailable ? undefined : () => bridgeRef.current?.post({ type: 'close' })} onSend={send} onRetry={retry}
      onAttach={uploads ? attach : undefined} onRenewFile={renewFile} notice={notice}
      gate={view.gate === 'form' ? <PrechatForm prechat={prechat} prefill={identity} onSubmit={submitDetails} focus={chat.open} />
        : view.gate === 'wait' ? <div aria-busy="true" data-testid="webchat-details-wait" /> : undefined}
      card={view.card && <PrechatForm prechat={prechat} prefill={identity} onSubmit={submitDetails} onDismiss={() => setDismissed(true)} />}
      starters={view.starters ? <Starters items={shownPrechat.starters} onPick={(text) => send(text, '')} />
        : chips && <Starters items={chips} label={t('chipsLabel')} onPick={(text) => send(text, '')} />} />
  );
}
