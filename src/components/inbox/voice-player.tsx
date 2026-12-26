'use client';

// A02 (201): the one voice note player of the inbox, only while INBOX_COMPOSER_TOOLS_ENABLED is on. InboxView owns the
// player, so a note plays on while another chat is open; a small bar then controls it. With the switch off the context is
// null and every voice note keeps the browser's own player.
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Loader2, Pause, Play, RotateCw, X } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useCalls } from '@/components/calls/call-provider';
import { Bdi } from '@/components/ui/bdi';
import { useFormatter } from '@/lib/format/use-formatter';
import { isDeletedMessage } from '@/lib/inbox/deleted-message';
import { isHiddenMessage } from '@/lib/inbox/hidden-message';
import { cn } from '@/lib/utils';
import type { Conversation, Message } from '@/types';

export const VOICE_RATES = [1, 1.5, 2] as const;
export type VoiceRate = (typeof VOICE_RATES)[number];
export const VOICE_RATE_KEY = 'wacrm:inbox:voice-speed';
export const LENGTH_RETRY_MS = 3000;

export interface VoiceNote {
  id: string;
  conversationId: string;
  url: string;
  /** Already hidden or deleted when it was shown (an admin's copy, or one the workspace keeps): only a new mark stops it. */
  marked: boolean;
}
export interface VoiceState {
  note: VoiceNote | null;
  /** Asked to play; `loading` while no sound comes yet. */
  playing: boolean;
  loading: boolean;
  error: 'failed' | 'offline' | null;
  time: number;
  /** Null while the file has not said how long it is. */
  length: number | null;
  rate: VoiceRate;
  /** The note's own controls are on the screen, so the bar is not needed. */
  shown: boolean;
}
/** The message as the server gives it now: null when it is gone or may not be read, undefined when nobody could say. */
export type VoiceRow = { hidden_at?: unknown; deleted_by_customer_at?: unknown; deleted_in_phone_app_at?: unknown; media_url?: unknown } | null | undefined;

const isMarked = (row: NonNullable<VoiceRow>) => isHiddenMessage(row) || isDeletedMessage(row);
export const voiceNoteOf = (message: Message): VoiceNote =>
  ({ id: message.id, conversationId: message.conversation_id, url: message.media_url ?? '', marked: isMarked(message) });

const IDLE = { note: null, playing: false, loading: false, error: null, time: 0, length: null, shown: false } as const;

export class VoicePlayer {
  state: VoiceState = { ...IDLE, rate: 1 };
  private audio: HTMLAudioElement | null = null;
  private listeners = new Set<() => void>();
  /** How often each note is on the screen (the chat, and the panel of its files). */
  private onScreen = new Map<string, number>();
  /** Where to go on after an error, once the file is read again. */
  private resumeAt = 0;
  /** The address of each note's length sound that failed once. */
  private failedOnce = new WeakMap<HTMLAudioElement, string>();

  constructor(private readonly createAudio: () => HTMLAudioElement = () => new Audio()) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  private set(change: Partial<VoiceState>) {
    const next = { ...this.state, ...change };
    next.shown = !!next.note && this.onScreen.has(next.note.id);
    if ((Object.keys(next) as (keyof VoiceState)[]).every((key) => Object.is(next[key], this.state[key]))) return;
    this.state = next;
    for (const listener of [...this.listeners]) listener();
  }

  /** The inbox is open: reads the saved speed and gives way to any other sound of the page. The result closes the player. */
  attach(): () => void {
    let saved = NaN;
    try {
      saved = Number(localStorage.getItem(VOICE_RATE_KEY));
    } catch {
      // Storage can be closed (private windows): normal speed.
    }
    this.set({ rate: VOICE_RATES.find((rate) => rate === saved) ?? 1 });
    // The recording preview, a video, a call recording or the ringtone starts. Our own sound is not in the document.
    const other = (event: Event) => {
      if (!(event.target as HTMLMediaElement).muted) this.pause();
    };
    document.addEventListener('play', other, true);
    return () => {
      document.removeEventListener('play', other, true);
      this.stop();
    };
  }

  /** The note's own controls came on the screen; the result takes them off again. */
  register(note: VoiceNote): () => void {
    this.onScreen.set(note.id, (this.onScreen.get(note.id) ?? 0) + 1);
    const current = this.state.note;
    // Our own recording, played before it was saved, has its real id now.
    const saved = current?.id.startsWith('temp-') && current.url === note.url && current.conversationId === note.conversationId;
    this.set(saved ? { note } : {});
    return () => {
      const left = (this.onScreen.get(note.id) ?? 1) - 1;
      if (left > 0) this.onScreen.set(note.id, left);
      else this.onScreen.delete(note.id);
      this.set({});
    };
  }

  /** Our own recording got its real id: from now on an event about it, or check(), can stop it. */
  saved(from: string, id: string) {
    const { note } = this.state;
    if (note?.id === from) this.set({ note: { ...note, id } });
  }

  /**
   * The sound that only tells a note's length did not load. `gone` runs when a second try a moment later fails too while
   * online: the address has expired. A lost connection never says that, so the note can still be tried again.
   */
  lengthFailed(id: string, audio: HTMLAudioElement, gone: () => void) {
    const NETWORK = 2; // MediaError.MEDIA_ERR_NETWORK
    if (navigator.onLine === false || audio.error?.code === NETWORK) return;
    if (this.failedOnce.get(audio) !== audio.src) {
      this.failedOnce.set(audio, audio.src);
      setTimeout(() => { if (audio.isConnected) audio.load(); }, LENGTH_RETRY_MS);
      return;
    }
    const mine = this.state.note?.id === id;
    if (mine && !this.state.error) return;
    if (mine) this.stop();
    gone();
  }

  toggle(note: VoiceNote) {
    if (this.state.note?.id === note.id && this.state.playing) this.pause();
    else this.play(note);
  }

  play(note: VoiceNote) {
    const audio = (this.audio ??= this.connect());
    const { note: current, error, time } = this.state;
    const same = current?.id === note.id;
    if (!same || error) {
      this.resumeAt = same ? time : 0;
      audio.src = note.url;
      this.set({ note, playing: true, loading: true, error: null, time: this.resumeAt, length: same ? this.state.length : null });
    }
    // Loading a file sets the speed back to the default one.
    audio.defaultPlaybackRate = audio.playbackRate = this.state.rate;
    // The ringtone and calls have no controls: they are left alone.
    document.querySelectorAll<HTMLMediaElement>('audio[controls], video[controls]').forEach((media) => media.pause());
    void audio.play().catch((reason: unknown) => {
      if (this.state.note?.id !== note.id) return;
      const name = (reason as { name?: string } | null)?.name;
      // Paused or replaced before it began, or the browser wants another tap: no error.
      if (name === 'AbortError' || name === 'NotAllowedError') this.sync();
      else this.fail();
    });
  }

  pause() {
    this.audio?.pause();
  }

  seek(time: number) {
    if (!this.audio || !this.state.note) return;
    this.audio.currentTime = time;
    this.sync();
  }

  setRate(rate: VoiceRate) {
    if (this.audio) this.audio.defaultPlaybackRate = this.audio.playbackRate = rate;
    try {
      localStorage.setItem(VOICE_RATE_KEY, String(rate));
    } catch {
      // Not remembered, still used.
    }
    this.set({ rate });
  }

  stop() {
    if (!this.state.note) return;
    this.set(IDLE);
    if (!this.audio) return;
    this.audio.pause();
    this.audio.removeAttribute('src');
    this.audio.load();
  }

  /** The message was hidden or deleted. */
  messageGone(id: string | undefined) {
    if (id && this.state.note?.id === id) this.stop();
  }

  /** The whole chat was deleted. */
  chatGone(id: string | undefined) {
    if (id && this.state.note?.conversationId === id) this.stop();
  }

  /** Asks the server whether the member may still hear the note: a missed event, an erased chat, or access that was taken away. */
  async check(read: (id: string) => Promise<VoiceRow>) {
    const note = this.state.note;
    if (!note || note.id.startsWith('temp-')) return;
    const row = await read(note.id);
    if (row === undefined) return;
    if (!row || !row.media_url || (isMarked(row) && !note.marked)) this.messageGone(note.id);
  }

  private connect(): HTMLAudioElement {
    const audio = this.createAudio();
    for (const event of ['play', 'playing', 'pause', 'waiting', 'canplay', 'timeupdate', 'durationchange', 'seeked'])
      audio.addEventListener(event, this.sync);
    audio.addEventListener('loadedmetadata', () => {
      if (this.resumeAt) audio.currentTime = this.resumeAt;
      this.resumeAt = 0;
      this.sync();
    });
    audio.addEventListener('ended', () => this.stop());
    audio.addEventListener('error', () => this.fail());
    return audio;
  }

  /** The state follows the sound, also when it is paused with a headset or the keyboard's media keys. */
  private sync = () => {
    const audio = this.audio;
    if (!audio || !this.state.note || this.state.error) return;
    this.set({
      playing: !audio.paused,
      loading: !audio.paused && audio.readyState < 3,
      time: this.resumeAt || audio.currentTime,
      length: Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : this.state.length,
    });
  };

  private fail() {
    if (!this.state.note || this.state.error) return;
    this.set({ playing: false, loading: false, error: navigator.onLine === false ? 'offline' : 'failed' });
    this.audio?.pause();
  }
}

const VoicePlayerContext = createContext<VoicePlayer | null>(null);
export const VoicePlayerProvider = VoicePlayerContext.Provider;
/** Null while the switch is off, and outside the inbox. */
export const useVoicePlayer = () => useContext(VoicePlayerContext);

/** `select` gives a part of the state as it is kept there, so a chat full of notes draws only the one that plays. */
function useVoiceState<T>(player: VoicePlayer, select: (state: VoiceState) => T): T {
  const read = () => select(player.state);
  return useSyncExternalStore(player.subscribe, read, read);
}

/** Minutes and seconds, as in the composer's recording clock. */
export const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;

const ROUND = 'inline-flex size-8 shrink-0 items-center justify-center rounded-full transition-colors duration-150 hover:bg-current/10 focus-visible:outline-2 pointer-coarse:size-11';
/** A click must not take the focus from the reply being typed; the keyboard still reaches the button. */
const keepFocus = (event: React.MouseEvent) => event.preventDefault();

function PlayButton({ note, state, onToggle }: { note: VoiceNote; state: VoiceState | null; onToggle: () => void }) {
  const t = useTranslations('VoicePlayer');
  const label = t(state?.error ? 'retry' : state?.playing ? 'pause' : 'play');
  const Icon = state?.error ? RotateCw : state?.loading ? Loader2 : state?.playing ? Pause : Play;
  return (
    <button type="button" onMouseDown={keepFocus} onClick={onToggle} aria-label={label} title={label} data-voice-note-play={note.id} className={ROUND}>
      <Icon className={cn('size-4', state?.loading ? 'animate-spin motion-reduce:animate-none' : !state?.error && 'fill-current')} aria-hidden />
    </button>
  );
}

function SpeedButton({ player }: { player: VoicePlayer }) {
  const t = useTranslations('VoicePlayer');
  const format = useFormatter();
  const rate = useVoiceState(player, (state) => state.rate);
  const speed = `${format.number(rate)}×`;
  return (
    <button
      type="button"
      onMouseDown={keepFocus}
      onClick={() => player.setRate(VOICE_RATES[(VOICE_RATES.indexOf(rate) + 1) % VOICE_RATES.length])}
      aria-label={t('speed', { speed })}
      title={t('speed', { speed })}
      className="inline-flex h-8 w-10 shrink-0 items-center justify-center rounded-full text-xs font-semibold tabular-nums transition-colors duration-150 hover:bg-current/10 focus-visible:outline-2 pointer-coarse:size-11"
    >
      <span dir="ltr">{speed}</span>
    </button>
  );
}

/** One voice note in the chat or in the panel of its files. */
export function VoiceNotePlayer({ player, note, label, preload = 'metadata', className, onGone }: {
  player: VoicePlayer;
  note: VoiceNote;
  label?: string;
  /** 'none': nothing is read before it plays, so its length is not known yet. */
  preload?: 'metadata' | 'none';
  className?: string;
  /** The file cannot be read any more, as with an expired Instagram address. */
  onGone?: () => void;
}) {
  const t = useTranslations('VoicePlayer');
  const state = useVoiceState(player, (all) => (all.note?.id === note.id ? all : null));
  const [ownLength, setOwnLength] = useState<number | null>(null);
  const { id, conversationId, url, marked } = note;
  useEffect(() => player.register({ id, conversationId, url, marked }), [player, id, conversationId, url, marked]);
  const length = state?.length ?? ownLength;
  const time = state?.time ?? 0;
  return (
    // A click here is for the player, not for the message's info card.
    <div role="group" aria-label={label ?? t('note')} data-voice-note={id} onClick={(event) => event.stopPropagation()} className={cn('w-60 max-w-full', className)}>
      <div className="flex items-center gap-1">
        <PlayButton note={note} state={state} onToggle={() => player.toggle(note)} />
        <input
          type="range"
          min={0}
          max={length ?? 1}
          step="any"
          value={length ? Math.min(time, length) : 0}
          disabled={!state || !!state.error || !length}
          aria-label={t('position')}
          aria-valuetext={length ? t('positionOf', { time: clock(time), length: clock(length) }) : clock(time)}
          onChange={(event) => player.seek(Number(event.target.value))}
          className="h-8 min-w-0 flex-1 accent-current pointer-coarse:h-11"
        />
        <span dir="ltr" className="min-w-8 shrink-0 text-center text-xs tabular-nums">{state && (time > 0 || !length) ? clock(time) : length ? clock(length) : ''}</span>
        <SpeedButton player={player} />
      </div>
      <p role="status" className={state?.error ? 'mt-1 text-xs' : 'sr-only'}>{state?.error && t(state.error)}</p>
      {/* Only to know how long the note is before it plays, as the browser's own player does. */}
      {preload === 'metadata' && (
        <audio src={url} preload="metadata" hidden
          onError={onGone && ((event) => player.lengthFailed(id, event.currentTarget, onGone))}
          onDurationChange={(event) => { const { duration } = event.currentTarget; if (Number.isFinite(duration)) setOwnLength(duration); }} />
      )}
    </div>
  );
}

/** Shown while a note plays (or waits, paused) whose own controls are not on the screen. */
export function VoicePlayerBar({ player, conversations, activeConversation, nameOf, onOpen }: {
  player: VoicePlayer;
  conversations: Conversation[];
  activeConversation: Conversation | null;
  /** The name as the chat list shows it: a hidden phone number is masked there too. */
  nameOf: (conversation: Conversation) => string;
  onOpen: (conversationId: string, messageId: string) => void;
}) {
  const state = useVoiceState(player, (all) => (all.note ? all : null));
  // The list may no longer hold the chat (a filter): its last known row still names it. A note starts in its open chat.
  const [chat, setChat] = useState<Conversation | null>(null);
  const id = state?.note?.conversationId;
  const found = id ? conversations.find((c) => c.id === id) ?? (activeConversation?.id === id ? activeConversation : null) : null;
  if (found && found !== chat) setChat(found);
  // A ring stops the note by its own sound; a call the member starts does it here. Playing during a call stays possible.
  const inCall = !!useCalls()?.sessions.length;
  useEffect(() => {
    if (inCall) player.pause();
  }, [inCall, player]);
  if (!state?.note || state.shown) return null;
  const named = found ?? (chat?.id === id ? chat : null);
  return <Bar player={player} state={state} note={state.note} name={named && nameOf(named)} onOpen={onOpen} />;
}

function Bar({ player, state, note, name: chatName, onOpen }: {
  player: VoicePlayer; state: VoiceState; note: VoiceNote; name: string | null; onOpen: (conversationId: string, messageId: string) => void;
}) {
  const t = useTranslations('VoicePlayer');
  const tTools = useTranslations('ChatTools');
  const ref = useRef<HTMLDivElement>(null);
  const cameFrom = useRef<HTMLElement | null>(null);
  // Runs while the bar is still on the page.
  useLayoutEffect(() => {
    const bar = ref.current;
    return () => {
      if (!bar) return;
      const ended = !player.state.note;
      if (bar.contains(document.activeElement)) {
        const own = ended ? null : document.querySelector<HTMLElement>(`[data-voice-note-play="${CSS.escape(player.state.note!.id)}"]:not([data-voice-bar] *)`);
        (own ?? cameFrom.current)?.focus({ preventScroll: true });
      }
      // The chat gets the bar's height back on top: the lines being read stay where they are.
      const messages = ended ? bar.parentElement?.querySelector('.studio-messages') : null;
      if (messages) messages.scrollTop -= bar.offsetHeight;
    };
  }, [player]);
  const name = chatName ?? t('note');
  return (
    <div
      ref={ref}
      role="region"
      aria-label={t('player')}
      data-voice-bar
      onFocus={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) cameFrom.current = event.relatedTarget as HTMLElement | null;
      }}
      className="bg-card border-border text-foreground flex shrink-0 items-center gap-1 border-b px-2 py-1"
    >
      <PlayButton note={note} state={state} onToggle={() => player.toggle(note)} />
      <button
        type="button"
        onMouseDown={keepFocus}
        onClick={() => onOpen(note.conversationId, note.id)}
        aria-label={`${name}: ${tTools('files.showInChat')}`}
        className="hover:bg-muted flex min-w-0 flex-1 flex-col justify-center rounded-lg px-2 py-0.5 text-start transition-colors duration-150 focus-visible:outline-2 pointer-coarse:min-h-11"
      >
        <span className="w-full truncate text-[13px] leading-tight font-medium"><Bdi>{name}</Bdi></span>
        <span className={cn('text-muted-foreground w-full text-[11px] leading-tight tabular-nums', !state.error && 'truncate')}>
          {state.error ? t(state.error) : <>{t('note')} · <span dir="ltr">{state.length ? `${clock(state.time)} / ${clock(state.length)}` : clock(state.time)}</span></>}
        </span>
      </button>
      <span role="status" className="sr-only">{state.error && t(state.error)}</span>
      <SpeedButton player={player} />
      <button type="button" onMouseDown={keepFocus} onClick={() => player.stop()} aria-label={t('close')} title={t('close')} className={ROUND}>
        <X className="size-4" aria-hidden />
      </button>
    </div>
  );
}
