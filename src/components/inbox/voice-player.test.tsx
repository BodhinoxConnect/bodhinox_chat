// A02 (201): the one voice note player of the inbox. No DOM in the unit suite: the sound and the document are stand-ins.
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import en from '../../../messages/en.json';
import type { Conversation, Message } from '@/types';
import { MessageBubble } from './message-bubble';
import { clock, LENGTH_RETRY_MS, VOICE_RATE_KEY, VoicePlayer, VoicePlayerBar, VoicePlayerProvider, type VoiceNote, type VoiceRow } from './voice-player';

vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({}) }));

class Sound {
  src = ''; paused = true; currentTime = 0; duration = NaN; readyState = 4; playbackRate = 1; defaultPlaybackRate = 1;
  on = new Map<string, (() => void)[]>();
  refuse: { name: string } | null = null;
  addEventListener(type: string, run: () => void) { this.on.set(type, [...(this.on.get(type) ?? []), run]); }
  say(type: string) { this.on.get(type)?.forEach((run) => run()); }
  play = vi.fn(() => {
    if (this.refuse) return Promise.reject(this.refuse);
    this.paused = false; this.say('play');
    return Promise.resolve();
  });
  pause = vi.fn(() => { if (!this.paused) { this.paused = true; this.say('pause'); } });
  removeAttribute() { this.src = ''; }
  load() { this.currentTime = 0; }
}
const note = (id: string, over: Partial<VoiceNote> = {}): VoiceNote => ({ id, conversationId: 'c1', url: `/api/whatsapp/media/${id}`, marked: false, ...over });

let sound: Sound;
let made: number;
let player: VoicePlayer;
let store: Map<string, string>;
let pageListeners: Map<string, (event: { target: unknown }) => void>;
let onPage: { pause: () => void }[];
let detach: () => void;
beforeEach(() => {
  store = new Map(); pageListeners = new Map(); onPage = []; made = 0;
  vi.stubGlobal('localStorage', { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => store.set(key, value) });
  vi.stubGlobal('document', {
    addEventListener: (type: string, run: (event: { target: unknown }) => void) => pageListeners.set(type, run),
    removeEventListener: (type: string) => pageListeners.delete(type),
    querySelectorAll: () => onPage,
  });
  vi.stubGlobal('navigator', { onLine: true });
  sound = new Sound();
  player = new VoicePlayer(() => { made += 1; return sound as unknown as HTMLAudioElement; });
  detach = player.attach();
});
afterEach(() => vi.unstubAllGlobals());

describe('one player', () => {
  it('plays a note from its plain address, and the next one with the same player', () => {
    player.play(note('a'));
    expect(sound.src).toBe('/api/whatsapp/media/a');
    expect(player.state).toMatchObject({ playing: true, note: { id: 'a' } });
    player.play(note('b'));
    expect(sound.src).toBe('/api/whatsapp/media/b');
    expect(player.state).toMatchObject({ playing: true, time: 0, note: { id: 'b' } });
    expect(made).toBe(1);
  });

  it('pauses, goes on from there and ends', () => {
    player.toggle(note('a'));
    sound.duration = 12; sound.currentTime = 5; sound.say('timeupdate');
    player.toggle(note('a'));
    expect(player.state).toMatchObject({ playing: false, time: 5, length: 12 });
    sound.src = 'untouched';
    player.toggle(note('a'));
    expect(sound.src).toBe('untouched');
    expect(player.state).toMatchObject({ playing: true, time: 5 });
    player.seek(9);
    expect(player.state.time).toBe(9);
    sound.say('ended');
    expect(player.state).toMatchObject({ note: null, playing: false });
    expect(sound.src).toBe('');
  });

  it('does not take the length of a file that does not say it', () => {
    player.play(note('a'));
    sound.duration = Infinity; sound.say('durationchange');
    expect(player.state.length).toBeNull();
  });

  it('never sounds together with another player of the page, and leaves muted videos alone', () => {
    const preview = { pause: vi.fn() };
    onPage = [preview];
    player.play(note('a'));
    expect(preview.pause).toHaveBeenCalled();
    pageListeners.get('play')!({ target: { muted: true } });
    expect(player.state.playing).toBe(true);
    pageListeners.get('play')!({ target: { muted: false } });
    expect(player.state).toMatchObject({ playing: false, note: { id: 'a' } });
  });

  it('stops when the inbox closes', () => {
    player.play(note('a'));
    detach();
    expect(player.state.note).toBeNull();
    expect(sound.paused).toBe(true);
    expect(pageListeners.size).toBe(0);
  });
});

describe('speed', () => {
  it('is used at once, for the next note and after a reload', () => {
    player.play(note('a'));
    player.setRate(1.5);
    expect(sound.playbackRate).toBe(1.5);
    player.play(note('b'));
    expect(sound.defaultPlaybackRate).toBe(1.5);
    const later = new VoicePlayer();
    later.attach();
    expect(later.state.rate).toBe(1.5);
  });

  it('ignores a stored value it does not know, and closed storage', () => {
    store.set(VOICE_RATE_KEY, '17');
    player.attach();
    expect(player.state.rate).toBe(1);
    vi.stubGlobal('localStorage', { getItem: () => { throw new Error('closed'); }, setItem: () => { throw new Error('closed'); } });
    player.attach();
    player.setRate(2);
    expect(player.state.rate).toBe(2);
  });
});

describe('a message that is gone', () => {
  it('stops for its own message or chat only', () => {
    player.play(note('a'));
    player.messageGone('b'); player.messageGone(undefined); player.chatGone('c2'); player.chatGone(undefined);
    expect(player.state.note?.id).toBe('a');
    player.messageGone('a');
    expect(player.state.note).toBeNull();
    player.play(note('a'));
    player.chatGone('c1');
    expect(player.state.note).toBeNull();
  });

  const after = async (row: VoiceRow, over: Partial<VoiceNote> = {}) => {
    player.play(note('a', over));
    await player.check(async () => row);
    return player.state.note !== null;
  };
  it('asks the server: gone, hidden, deleted or erased stops it; no answer does not', async () => {
    const row = { media_url: '/x', hidden_at: null };
    expect(await after(row)).toBe(true);
    expect(await after(undefined)).toBe(true);
    expect(await after(null)).toBe(false);
    expect(await after({ ...row, media_url: null })).toBe(false);
    expect(await after({ ...row, hidden_at: 'now' })).toBe(false);
    expect(await after({ ...row, deleted_by_customer_at: 'now' })).toBe(false);
    // An admin's own copy of a hidden message, played as such.
    expect(await after({ ...row, hidden_at: 'now' }, { marked: true })).toBe(true);
  });

  it('does not stop a note that began while the server was asked', async () => {
    player.play(note('a'));
    await player.check(async () => { player.play(note('b')); return null; });
    expect(player.state.note?.id).toBe('b');
  });

  it('knows a just sent recording by its new id', async () => {
    const read = vi.fn(async () => null);
    player.play(note('temp-1', { url: '/file' }));
    await player.check(read);
    expect(read).not.toHaveBeenCalled();
    player.register(note('m1', { url: '/file' }));
    expect(player.state).toMatchObject({ note: { id: 'm1' }, shown: true, playing: true });
  });
});

describe('a recording played before it was saved', () => {
  it('takes its real id while another chat is open, so it can be stopped', async () => {
    player.play(note('temp-1', { url: '/file' }));
    player.saved('temp-2', 'other');
    expect(player.state.note?.id).toBe('temp-1');
    player.saved('temp-1', 'm1');
    expect(player.state).toMatchObject({ playing: true, note: { id: 'm1', conversationId: 'c1', url: '/file' } });
    const read = vi.fn(async () => null);
    await player.check(read);
    expect(read).toHaveBeenCalledWith('m1');
    expect(player.state.note).toBeNull();
  });
});

describe('a file that is gone', () => {
  const lengthSound = (code = 4) => ({ src: '/x', isConnected: true, error: { code }, load: vi.fn() });
  const fails = (audio: ReturnType<typeof lengthSound>, gone: () => void) => player.lengthFailed('a', audio as unknown as HTMLAudioElement, gone);
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('is said when the length cannot be read twice, and an error of the note ends with it', () => {
    const audio = lengthSound(); const gone = vi.fn();
    player.play(note('a')); sound.say('error');
    fails(audio, gone);
    expect(gone).not.toHaveBeenCalled();
    vi.advanceTimersByTime(LENGTH_RETRY_MS);
    expect(audio.load).toHaveBeenCalledTimes(1);
    fails(audio, gone);
    expect(gone).toHaveBeenCalledTimes(1);
    expect(player.state.note).toBeNull();
  });

  it('is not said for a lost connection, nor for a note that plays: another try stays possible', () => {
    const gone = vi.fn();
    const cut = lengthSound(2);
    fails(cut, gone); fails(cut, gone);
    const audio = lengthSound();
    fails(audio, gone);
    vi.stubGlobal('navigator', { onLine: false });
    fails(audio, gone);
    vi.stubGlobal('navigator', { onLine: true });
    player.play(note('a'));
    fails(audio, gone);
    expect(gone).not.toHaveBeenCalled();
    expect(player.state).toMatchObject({ playing: true, note: { id: 'a' } });
  });

  it('is not read again once its chat was left', () => {
    const audio = lengthSound();
    fails(audio, vi.fn());
    audio.isConnected = false;
    vi.advanceTimersByTime(LENGTH_RETRY_MS);
    expect(audio.load).not.toHaveBeenCalled();
  });
});

describe('an error', () => {
  it('says whether the file or the connection failed, and goes on where it was', () => {
    player.play(note('a'));
    sound.duration = 12; sound.currentTime = 7; sound.say('timeupdate');
    vi.stubGlobal('navigator', { onLine: false });
    sound.say('error');
    expect(player.state).toMatchObject({ error: 'offline', playing: false, time: 7 });
    vi.stubGlobal('navigator', { onLine: true });
    player.toggle(note('a'));
    expect(player.state).toMatchObject({ error: null, playing: true, time: 7 });
    sound.currentTime = 0; sound.say('loadedmetadata');
    expect(sound.currentTime).toBe(7);
  });

  it('is not shown when the play was only cut short', async () => {
    sound.refuse = { name: 'AbortError' };
    player.play(note('a'));
    await Promise.resolve(); await Promise.resolve();
    expect(player.state).toMatchObject({ error: null, playing: false });
    sound.refuse = { name: 'NotSupportedError' };
    player.play(note('a'));
    await Promise.resolve(); await Promise.resolve();
    expect(player.state.error).toBe('failed');
  });
});

const chat = { id: 'c1', channel: 'whatsapp', contact: { name: '', phone: '+91 ••••••• 210' } } as unknown as Conversation;
const draw = (child: React.ReactNode, value: VoicePlayer | null = player) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={en} timeZone="UTC"><VoicePlayerProvider value={value}>{child}</VoicePlayerProvider></NextIntlClientProvider>);
const bar = () => draw(<VoicePlayerBar player={player} conversations={[chat]} activeConversation={null} nameOf={(c) => c.contact!.phone!} onOpen={() => {}} />);

describe('on the screen', () => {
  const t = en.VoicePlayer;
  it('shows the bar only while the controls of the note are not there, with the name of the chat list', () => {
    expect(bar()).toBe('');
    const off = player.register(note('a'));
    const offAgain = player.register(note('a'));
    player.play(note('a'));
    expect(bar()).toBe('');
    off();
    expect(bar()).toBe('');
    offAgain();
    for (const text of ['+91 ••••••• 210', t.pause, t.close, 'Speed: 1×']) expect(bar()).toContain(text);
    player.stop();
    expect(bar()).toBe('');
  });

  it('says the error in a sentence and offers another try', () => {
    player.play(note('a'));
    sound.say('error');
    expect(bar()).toContain(t.failed);
    expect(bar()).toContain(`aria-label="${t.retry}"`);
  });

  const message = { id: 'm', conversation_id: 'c1', sender_type: 'customer', content_type: 'audio', media_url: '/api/whatsapp/media/1', status: 'delivered', created_at: '2026-01-01T12:00:00Z' } as Message;
  it.each(['whatsapp', 'instagram'] as const)('keeps the browser player while the switch is off (%s)', (channel) => {
    const off = draw(<MessageBubble message={message} channel={channel} />, null);
    expect(off).toMatch(/<audio src="\/api\/whatsapp\/media\/1" controls=""/);
    expect(off).not.toContain('data-voice-note');
    const on = draw(<MessageBubble message={message} channel={channel} />);
    expect(on).toContain('data-voice-note="m"');
    expect(on).not.toContain('controls=""');
  });

  it('writes minutes and seconds', () => {
    expect([clock(0), clock(9.9), clock(75)]).toEqual(['0:00', '0:09', '1:15']);
  });
});
