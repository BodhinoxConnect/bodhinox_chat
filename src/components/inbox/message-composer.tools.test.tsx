// A02 (220, 241, 200): several files, drop and paste, the link preview and the files of saved replies in the composer,
// and that nothing changes while the switch is off. No DOM in the unit suite: the composer is called as a function, its
// state lives in `h.cells` by call order, and effects run after each draw with their dependencies and cleanups.
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Cell = { value?: unknown; deps?: unknown[]; cleanup?: unknown; run?: () => unknown };
const h = vi.hoisted(() => ({
  on: false, cells: [] as Cell[], next: 0, dirty: false, pending: [] as Cell[], canSend: true,
  followUps: null as unknown as { onLost: (words: string, fromComposer: boolean) => boolean },
  upload: vi.fn(), remove: vi.fn(), fetch: vi.fn(), error: vi.fn(), warning: vi.fn(), typing: vi.fn(),
}));
vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  const cell = () => (h.cells[h.next++] ??= {});
  const same = (c: Cell, deps?: unknown[]) => !!deps && !!c.deps && deps.every((d, i) => Object.is(d, c.deps![i]));
  const useState = (initial: unknown) => {
    if (!h.on) return actual.useState(initial);
    const c = cell();
    if (!('value' in c)) c.value = typeof initial === 'function' ? initial() : initial;
    return [c.value, (value: unknown) => {
      const next = typeof value === 'function' ? value(c.value) : value;
      if (!Object.is(next, c.value)) { c.value = next; h.dirty = true; }
    }];
  };
  const useRef = (initial: unknown) => {
    if (!h.on) return actual.useRef(initial);
    const c = cell();
    return (c.value ??= { current: initial });
  };
  const memo = (make: () => unknown, deps: unknown[]) => {
    if (!h.on) return actual.useMemo(make, deps);
    const c = cell();
    if (!same(c, deps)) { c.value = make(); c.deps = deps; }
    return c.value;
  };
  const useCallback = (fn: () => unknown, deps: unknown[]) => memo(() => fn, deps);
  const useEffect = (run: () => unknown, deps?: unknown[]) => {
    if (!h.on) return actual.useEffect(run as () => void, deps);
    const c = cell();
    if (same(c, deps)) return;
    c.deps = deps; c.run = run;
    h.pending.push(c);
  };
  const useImperativeHandle: typeof actual.useImperativeHandle = (ref, make, deps) => { if (!h.on) actual.useImperativeHandle(ref, make, deps); };
  const hooks = { useState, useRef, useMemo: memo, useCallback, useEffect, useImperativeHandle };
  return { ...actual, ...hooks, default: { ...actual, ...hooks } };
});
vi.mock('next-intl', () => ({
  useTranslations: (ns: string) => (key: string, values?: Record<string, unknown>) => `${ns}.${key}${values ? `:${Object.values(values).join()}` : ''}`,
}));
vi.mock('sonner', () => ({ toast: { error: h.error, warning: h.warning, success: vi.fn() } }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ account: { name: 'Shop' }, profile: { full_name: 'Asha' }, accountId: 'acc' }) }));
vi.mock('@/hooks/use-can', () => ({ useCan: () => h.canSend }));
vi.mock('@/lib/auth/client', () => ({ authFetch: h.fetch }));
vi.mock('@/lib/storage/upload-media', async (original) => ({
  ...(await original<typeof import('@/lib/storage/upload-media')>()), uploadAccountMedia: h.upload, deleteAccountMedia: h.remove,
}));
vi.mock('@/lib/media/resize-image', () => ({
  toSticker: async (file: File) => (file.name === 'moving.webp' ? 'too_large' : file.name === 'no-webp.png' ? 'needs_webp' : new File(['s'], 'sticker.webp', { type: 'image/webp' })),
  shrinkPhoto: async (file: File) => file, isMovingWebp: async (file: File) => file.name === 'moving.webp',
}));
vi.mock('@/lib/inbox/customer-typing-ping', () => ({ tellCustomerTyping: h.typing }));
vi.mock('opus-recorder', () => ({ default: class { ondataavailable?: (bytes: Uint8Array) => void; start = async () => {}; stop = async () => { this.ondataavailable?.(new Uint8Array(5)); }; } }));
vi.mock('./ai-assist/ai-translate', () => ({ TranslationPanel: () => null, useAiTranslate: () => ({ available: false }) }));
vi.mock('./ai-assist/ai-rewrite', () => ({ DictateButton: () => null, RewriteMenuItems: () => null, useAiRewrite: () => ({ available: false }) }));
vi.mock('./follow-up-bar', () => ({ useFollowUps: (options: typeof h.followUps) => { h.followUps = options; return { list: null, dialogs: null, menuItems: null }; } }));
vi.mock('./voice-player', () => ({ useVoicePlayer: () => null }));

import type { QuickReplyFile } from '@/types';
import { ComposerDrafts, pastedFiles, type MediaDraft } from './composer-drafts';
import { firstLink, LinkPreviewCard } from './link-preview-card';
import { ContactCardDialog } from './contact-card-dialog';
import { MessageComposer, type SendMediaPayload } from './message-composer';
import { MediaPicker } from './media-library/media-picker';
import { QuickReplyPicker } from './quick-reply-picker';

type Props = React.ComponentProps<typeof MessageComposer>;
type Any = Record<string, unknown> & { children?: ReactNode };
let props: Props;
let tree: ReactElement<Any>;
const onSend = vi.fn<Props['onSend']>();
const onSendMedia = vi.fn<Props['onSendMedia']>();

function draw(change: Partial<Props> = {}) {
  props = { ...props, ...change };
  for (let i = 0; i < 20; i++) {
    h.dirty = false; h.next = 0; h.on = true;
    tree = MessageComposer(props) as ReactElement<Any>;
    h.on = false;
    if (h.dirty) continue;
    const pending = h.pending.splice(0);
    for (const c of pending) if (typeof c.cleanup === 'function') c.cleanup();
    for (const c of pending) c.cleanup = c.run!();
    if (!h.dirty) return;
  }
  throw new Error('the composer keeps drawing itself');
}
/** Lets started work go on, then draws what it changed. */
const settle = async () => { for (let i = 0; i < 60; i++) await Promise.resolve(); draw(); };
/** What React does when the thread shows another chat: the composer has the chat's id as its key. */
const leave = () => { for (const c of h.cells) if (typeof c.cleanup === 'function') { c.cleanup(); c.cleanup = undefined; } };
const openOther = () => { leave(); h.cells = []; draw({ conversationId: 'c2' }); };

function search(node: ReactNode, match: (el: ReactElement<Any>) => boolean): ReactElement<Any> | null {
  if (Array.isArray(node)) { for (const child of node) { const hit = search(child, match); if (hit) return hit; } return null; }
  if (!isValidElement<Any>(node)) return null;
  return match(node) ? node : search(node.props.children, match);
}
const find = (match: (el: ReactElement<Any>) => boolean) => search(tree, match);
const call = (el: ReactElement<Any> | null, name: string, ...args: unknown[]) => (el!.props[name] as (...a: unknown[]) => unknown)(...args);
const row = () => find((el) => el.type === ComposerDrafts);
const names = () => (row()?.props.drafts as MediaDraft[]).map((d) => d.filename);
const type = (value: string) => { call(find((el) => el.type === 'textarea'), 'onChange', { target: { value } }); draw(); };
const sendButton = () => find((el) => el.props['aria-label'] === 'Inbox.composer.send');
const send = async () => { call(sendButton(), 'onClick'); await settle(); };

const file = (name: string, mime = 'image/png', bytes = 10) => new File([new Uint8Array(bytes)], name, { type: mime });
const transfer = (files: File[], text = '') => ({ files, types: files.length ? ['Files'] : ['text/plain'], getData: () => text }) as unknown as DataTransfer;
const event = (extra: object, inside = true) => ({ preventDefault: vi.fn(), currentTarget: { contains: () => inside }, target: {}, ...extra });
const drop = async (...files: File[]) => { call(tree, 'onDrop', event({ dataTransfer: transfer(files) })); await settle(); };

beforeEach(() => {
  h.cells = []; h.pending = []; h.canSend = true;
  vi.stubGlobal('window', { addEventListener: vi.fn(), removeEventListener: vi.fn(), matchMedia: () => ({ matches: false }) });
  vi.stubGlobal('requestAnimationFrame', (run: () => void) => run());
  h.upload.mockImplementation(async (_bucket: string, f: File) => ({ publicUrl: `/media/${f.name}`, path: `account-acc/${f.name}` }));
  h.remove.mockResolvedValue(undefined);
  onSend.mockResolvedValue(true);
  onSendMedia.mockResolvedValue(true);
  props = { conversationId: 'c1', sessionExpired: false, composerTools: true, onSend, onSendMedia, onSendInteractive: vi.fn(), onOpenTemplates: vi.fn(),
    onAddNote: async () => true, onClearReply: vi.fn() };
  draw();
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('the words of a refused scheduled message (A04, 218)', () => {
  const lost = (typed: string, fromComposer: boolean, options: { note?: boolean; back?: boolean; tab?: boolean } = {}) => {
    const typedTexts: NonNullable<Props['typedTexts']> = new Map([['c1', { text: typed, note: options.note === true }]]);
    leave(); h.cells = [];
    draw({ conversationId: 'c1', typedTexts: options.tab === false ? undefined : typedTexts });
    const { onLost } = h.followUps;
    openOther();
    if (options.back) { leave(); h.cells = []; draw({ conversationId: 'c1' }); }
    return [onLost('My words', fromComposer), typedTexts.get('c1')?.text];
  };

  it('go back to the composer they came from, or to an empty one', () => {
    expect(lost('My', true)).toEqual([true, 'My words']);
    expect(lost(' ', false)).toEqual([true, 'My words']);
  });

  it('never replace something else, a note or the text of a chat that is open again, and say so', () => {
    expect(lost('Something else', false)).toEqual([false, 'Something else']);
    expect(lost('A note', true, { note: true })).toEqual([false, 'A note']);
    expect(lost('My', true, { back: true })).toEqual([false, 'My']);
    expect(lost('My', true, { tab: false })[0]).toBe(false);
  });
});

describe('several files', () => {
  const five = ['1.png', '2.png', '3.png', '4.png', '5.png'].map((n) => file(n));
  const sent = () => onSendMedia.mock.calls.map(([p]) => p.mediaUrl);

  it('sends the text, then one request per file in order, each with its own caption; only the first message quotes', async () => {
    await drop(file('a.png'), file('b.pdf', 'application/pdf'));
    const [a, b] = row()!.props.drafts as MediaDraft[];
    call(row(), 'onCaptionChange', b.id, ' The bill ');
    draw({ replyTo: { id: 'm1', authorLabel: '', preview: '' } });
    type('Hello');
    await send();
    expect(onSend.mock.calls).toEqual([['Hello', 'm1', undefined]]);
    expect(onSendMedia.mock.calls.map(([p]) => p)).toEqual([
      { kind: 'image', mediaUrl: '/media/a.png', path: 'account-acc/a.png', caption: undefined, filename: undefined, replyToId: undefined },
      { kind: 'document', mediaUrl: '/media/b.pdf', path: 'account-acc/b.pdf', caption: 'The bill', filename: 'b.pdf', replyToId: undefined },
    ]);
    expect([a.id === b.id, names()]).toEqual([false, []]);
    expect(h.remove).not.toHaveBeenCalled();
  });

  it('stops at the third of five that fails: two stay, and the next Send sends only those two', async () => {
    onSendMedia.mockImplementation(async (p: SendMediaPayload) => p.mediaUrl !== '/media/3.png');
    await drop(...five);
    await send();
    expect(sent()).toEqual(['/media/1.png', '/media/2.png', '/media/3.png']);
    expect(names()).toEqual(['4.png', '5.png']);
    expect(h.warning).toHaveBeenCalledWith('Inbox.composer.filesKept:2', { description: 'Inbox.composer.filesStoppedAt:3.png' });
    await send();
    expect(sent()).toEqual(['1', '2', '3', '4', '5'].map((n) => `/media/${n}.png`));
    expect(names()).toEqual([]);
  });

  it('sends no file when the text before them fails, and a second Send while one is going on does nothing', async () => {
    onSend.mockResolvedValueOnce(false);
    await drop(file('a.png'));
    type('Hello');
    await send();
    expect([onSendMedia.mock.calls.length, names()]).toEqual([0, ['a.png']]);
    let finish!: (ok: boolean) => void;
    onSendMedia.mockReturnValueOnce(new Promise((done) => { finish = done; }));
    await send();
    expect(sendButton()!.props.disabled).toBe(true);
    await send();
    finish(true);
    await settle();
    expect(onSendMedia).toHaveBeenCalledOnce();
  });

  it('removes one file and deletes its upload; takes ten at most', async () => {
    await drop(...five);
    call(row(), 'onRemove', (row()!.props.drafts as MediaDraft[])[1].id, false);
    draw();
    expect(names()).toEqual(['1.png', '3.png', '4.png', '5.png']);
    expect(h.remove.mock.calls).toEqual([['chat-media', 'account-acc/2.png']]);
    await drop(...Array.from({ length: 8 }, (_, i) => file(`n${i}.png`)));
    expect(names()).toHaveLength(10);
    expect(h.error).toHaveBeenCalledWith('Inbox.composer.tooManyFiles:10');
  });

  it('a second drop waits for the first, so the order stays', async () => {
    let uploaded!: (v: object) => void;
    h.upload.mockReturnValueOnce(new Promise((done) => { uploaded = done; }));
    await drop(file('slow.png'));
    await drop(file('quick.png'));
    expect([h.upload.mock.calls.length, row()!.props.adding]).toEqual([1, 2]);
    uploaded({ publicUrl: '/media/slow.png', path: 'account-acc/slow.png' });
    await settle();
    expect([names(), row()!.props.adding]).toEqual([['slow.png', 'quick.png'], 0]);
  });

  it('a stuck upload can be given up: the text goes, later files are added, and its late upload is deleted', async () => {
    let uploaded!: (v: object) => void;
    h.upload.mockReturnValueOnce(new Promise((done) => { uploaded = done; }));
    await drop(file('stuck.png'), file('next.png'));
    type('Hello');
    expect(sendButton()!.props.disabled).toBe(true);
    call(row(), 'onCancelAdding');
    draw();
    expect([row()!.props.adding, sendButton()!.props.disabled]).toEqual([0, false]);
    await send();
    expect(onSend).toHaveBeenCalledOnce();
    await drop(file('later.png'));
    uploaded({ publicUrl: '/media/stuck.png', path: 'account-acc/stuck.png' });
    await settle();
    expect([names(), row()!.props.adding, h.upload.mock.calls.length]).toEqual([['later.png'], 0, 2]);
    expect(h.remove.mock.calls).toEqual([['chat-media', 'account-acc/stuck.png']]);
  });

  it('Enter in a caption while recording sends nothing: the text box is hidden then', async () => {
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: () => {} } });
    vi.stubGlobal('AudioContext', class {});
    await drop(file('a.png'));
    type('Not ready');
    call(find((el) => !!el.props.onClick && [el.props.children].flat().includes('Inbox.composer.voiceNote')), 'onClick');
    await vi.waitFor(() => { draw(); expect(find((el) => el.type === 'textarea')).toBeNull(); });
    call(row(), 'onSend');
    await settle();
    leave();
    expect([onSend.mock.calls.length, onSendMedia.mock.calls.length, names()]).toEqual([0, 0, ['a.png']]);
  });
});

describe('a draft belongs to its chat', () => {
  it('an upload that ends after the chat was left is deleted and added nowhere', async () => {
    let uploaded!: (v: object) => void;
    h.upload.mockReturnValueOnce(new Promise((done) => { uploaded = done; }));
    await drop(file('late.png'), file('never.png'));
    openOther();
    uploaded({ publicUrl: '/media/late.png', path: 'account-acc/late.png' });
    await settle();
    expect(names()).toEqual([]);
    expect(h.remove).toHaveBeenCalledWith('chat-media', 'account-acc/late.png');
    expect(h.upload).toHaveBeenCalledOnce();
  });

  it('opening another chat shows and sends none of the first chat\'s files, and deletes their uploads', async () => {
    await drop(file('a.png'));
    openOther();
    expect(names()).toEqual([]);
    expect(h.remove).toHaveBeenCalledWith('chat-media', 'account-acc/a.png');
    type('Hi');
    await send();
    expect(onSendMedia).not.toHaveBeenCalled();
  });

  it.each([[true, 3], [false, 2]])('a group being sent goes on to its own chat after leaving (works: %s)', async (ok, requests) => {
    let first!: (ok: boolean) => void;
    onSendMedia.mockReturnValueOnce(new Promise((done) => { first = done; })).mockResolvedValueOnce(ok);
    await drop(file('a.png'), file('b.png'), file('c.png'));
    await send();
    leave();
    expect(h.remove).not.toHaveBeenCalled();
    first(true);
    for (let i = 0; i < 60; i++) await Promise.resolve();
    expect(onSendMedia).toHaveBeenCalledTimes(requests);
    // Not sent and no composer to keep it in: said, and the upload deleted.
    expect(h.error.mock.calls).toEqual(ok ? [] : [['Inbox.composer.filesNotSent:1', { description: 'Inbox.composer.filesStoppedAt:b.png' }]]);
    expect(h.remove.mock.calls).toEqual(ok ? [] : [['chat-media', 'account-acc/c.png']]);
  });
});

describe('drop and paste', () => {
  it('is off for viewers, in a closed window, in a private note and beside the composer', async () => {
    const handlers = () => ['onDrop', 'onPaste', 'onDragOver'].map((name) => typeof tree.props[name]);
    expect(handlers()).toEqual(['function', 'function', 'function']);
    // A window opened from the composer is a React child too: its drops are its own.
    call(tree, 'onDrop', event({ dataTransfer: transfer([file('a.png')]) }, false));
    await settle();
    expect(h.upload).not.toHaveBeenCalled();
    draw({ sessionExpired: true });
    expect(handlers()).toEqual(['undefined', 'undefined', 'undefined']);
    draw({ sessionExpired: false });
    call(find((el) => el.props['aria-label'] === 'Inbox.composer.composeMode'), 'onValueChange', 'note');
    draw();
    expect([handlers(), row()]).toEqual([['undefined', 'undefined', 'undefined'], null]);
    h.canSend = false; h.cells = [];
    draw();
    expect(handlers()).toEqual(['undefined', 'undefined', 'undefined']);
  });

  it('checks type and size as the attach menu does, for each channel, and names what was left out', async () => {
    await drop(file('ok.png'), file('song.mp3', 'audio/mpeg'), file('app.exe', ''), file('huge.pdf', 'application/pdf', 17 * 1024 * 1024));
    expect(names()).toEqual(['ok.png']);
    expect(h.error.mock.calls).toEqual([
      ['Inbox.composer.fileTypeNotAllowed', { description: 'song.mp3, app.exe' }],
      ['Inbox.composer.fileTooLarge:17.0,Inbox.composer.mediaKind.document,16', { description: 'huge.pdf' }],
    ]);
    draw({ channel: 'instagram', lastCustomerAt: new Date().toISOString() });
    await drop(file('w.webp', 'image/webp'));
    expect(h.error).toHaveBeenLastCalledWith('Inbox.channel.notOnChannel', { description: 'w.webp' });
    draw({ channel: 'webchat' });
    await drop(file('v.mp4', 'video/mp4'));
    expect(h.error).toHaveBeenLastCalledWith('Inbox.channel.webchatFileTypes', { description: 'v.mp4' });
    expect(names()).toEqual(['ok.png']);
  });

  it('leaves out a moving WebP and a library photo of a type WhatsApp refuses', async () => {
    await drop(file('moving.webp', 'image/webp'), file('still.webp', 'image/webp'));
    expect(h.error.mock.calls).toEqual([['Inbox.composer.fileTypeNotAllowed', { description: 'moving.webp' }]]);
    const library = (name: string, content_type: string) =>
      call(find((el) => el.type === MediaPicker), 'onPick', { id: name, url: `/lib/${name}`, kind: 'image', filename: name, content_type });
    library('party.gif', 'image/gif');
    library('menu.png', 'image/png');
    draw();
    expect(h.error).toHaveBeenLastCalledWith('Inbox.composer.fileTypeNotAllowed', { description: 'party.gif' });
    expect(names()).toEqual(['still.webp', 'menu.png']);
  });

  it('pasted text stays text, also with a picture of it; a picture or a copied file is a file', async () => {
    const shot = file('image.png');
    expect(pastedFiles(transfer([shot], 'Total 40'))).toEqual([]);
    expect(pastedFiles(transfer([], 'Hello'))).toEqual([]);
    expect(pastedFiles(transfer([shot]))).toEqual([shot]);
    expect(pastedFiles(transfer([shot], 'image.png'))).toEqual([shot]);
    const text = event({ clipboardData: transfer([shot], 'Total 40') });
    call(tree, 'onPaste', text);
    expect(text.preventDefault).not.toHaveBeenCalled();
    call(tree, 'onPaste', event({ clipboardData: transfer([shot]) }));
    await settle();
    expect(names()).toEqual(['image.png']);
  });
});

describe('files of a saved reply', () => {
  const lib = (id: string, kind: QuickReplyFile['kind'], content_type: string, more: Partial<QuickReplyFile> = {}): QuickReplyFile =>
    ({ id, url: `/lib/${id}`, kind, filename: id, content_type, byte_size: 100, ...more });
  const files = [lib('menu.pdf', 'document', 'application/pdf'), lib('voice.ogg', 'audio', 'audio/ogg'), lib('gone.png', 'image', 'image/png', { available: false }),
    lib('party.gif', 'image', 'image/gif')];
  const pick = (content_text: string | null) => {
    call(find((el) => el.type === QuickReplyPicker), 'onPick', { id: 'q', kind: 'text', title: 'Menu', content_text, files });
    draw();
  };

  it('fills the text and adds the files, and waits for Send; library files are never deleted', async () => {
    pick('Our menu');
    expect(find((el) => el.type === 'textarea')!.props.value).toBe('Our menu');
    expect(names()).toEqual(['menu.pdf', 'voice.ogg']);
    expect(h.error.mock.calls).toEqual([
      ['Inbox.composer.fileNotAvailable', { description: 'gone.png' }], ['Inbox.composer.fileTypeNotAllowed', { description: 'party.gif' }],
    ]);
    expect([onSend.mock.calls.length, onSendMedia.mock.calls.length]).toEqual([0, 0]);
    call(row(), 'onRemove', (row()!.props.drafts as MediaDraft[])[1].id, false);
    await send();
    expect(onSendMedia.mock.calls.map(([p]) => [p.mediaUrl, p.path])).toEqual([['/lib/menu.pdf', '']]);
    expect(h.remove).not.toHaveBeenCalled();
  });

  it('leaves out what Instagram refuses, and a reply of files only leaves the text alone', () => {
    draw({ channel: 'instagram', lastCustomerAt: new Date().toISOString() });
    type('Hi');
    pick(null);
    expect(find((el) => el.type === 'textarea')!.props.value).toBe('Hi');
    expect(names()).toEqual(['menu.pdf']);
    expect(h.error).toHaveBeenCalledWith('Inbox.channel.notOnChannel', { description: 'voice.ogg, party.gif' });
  });
});

describe('link preview', () => {
  const preview = { site: 'example.com', title: '<b>Shop</b>', description: null, image: null };
  const card = () => find((el) => el.type === LinkPreviewCard);
  const wait = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); draw(); await settle(); };
  beforeEach(() => {
    vi.useFakeTimers();
    h.fetch.mockImplementation(async () => ({ ok: true, json: async () => ({ preview }) }));
  });

  it('asks once, 800 ms after typing stops, for the first link; the card sends link_preview', async () => {
    type('See https://example.com/a');
    await wait(700);
    type('See https://example.com/a. Or http://two.test');
    await wait(700);
    expect(h.fetch).not.toHaveBeenCalled();
    await wait(100);
    expect(h.fetch.mock.calls.map(([url, init]) => [url, init.body])).toEqual([['/api/inbox/link-preview', '{"url":"https://example.com/a"}']]);
    expect(card()!.props.preview).toEqual(preview);
    type('See https://example.com/a. Or http://two.test please');
    await wait(1000);
    expect(h.fetch).toHaveBeenCalledOnce();
    await send();
    expect(onSend.mock.calls[0][3]).toBe(true);
  });

  it('goes without a preview when the card is removed, there is none, or another channel is open', async () => {
    type('https://example.com/a');
    await wait(800);
    call(card(), 'onRemove');
    draw();
    type('https://example.com/a now');
    await wait(1000);
    expect([card(), h.fetch.mock.calls.length]).toEqual([null, 1]);
    // Also after writing a note in between.
    for (const mode of ['note', 'reply']) {
      call(find((el) => el.props['aria-label'] === 'Inbox.composer.composeMode'), 'onValueChange', mode);
      draw();
      await wait(1000);
    }
    expect([card(), h.fetch.mock.calls.length]).toEqual([null, 1]);
    await send();
    // A new message starts afresh.
    await wait(800);
    type('https://example.com/a');
    await wait(800);
    expect(card()).not.toBeNull();
    type('');
    h.fetch.mockImplementation(async () => ({ ok: true, json: async () => ({ preview: null }) }));
    type('https://example.com/b');
    await wait(800);
    expect(card()).toBeNull();
    await send();
    expect(onSend.mock.calls.map((args) => args.length)).toEqual([3, 3]);
    h.fetch.mockClear();
    draw({ channel: 'instagram', lastCustomerAt: new Date().toISOString() });
    type('https://example.com/c');
    await wait(800);
    expect(h.fetch).not.toHaveBeenCalled();
  });

  it('shows the page\'s words as text only, and reads web links only', () => {
    const html = renderToStaticMarkup(<LinkPreviewCard preview={preview} onRemove={() => {}} />);
    expect(html).toContain('&lt;b&gt;Shop&lt;/b&gt;');
    expect(html).toContain('aria-label="Inbox.composer.removeLinkPreview"');
    expect([firstLink('mail me at a@b.co or javascript:x'), firstLink('(https://a.test/x).')]).toEqual([null, 'https://a.test/x']);
  });
});

it('names every draft\'s remove button and caption for a screen reader', () => {
  const drafts: MediaDraft[] = [{ id: '1', kind: 'image', mediaUrl: '/a', path: '', filename: 'a.png', caption: '' }];
  const html = renderToStaticMarkup(<ComposerDrafts drafts={drafts} adding={2} allowCaption onCaptionChange={() => {}} onRemove={() => {}} onSend={() => {}} onCancelAdding={() => {}} />);
  for (const label of ['filesToSend', 'removeFile:a.png', 'captionFor:a.png']) expect(html).toContain(`aria-label="Inbox.composer.${label}"`);
  expect(html).toMatch(/role="status"[^>]*>.*addingFiles:2/);
});

describe.each([true, false])('WhatsApp extras (A02, 244 and 226), composer tools %s', (composerTools) => {
  const onSendContacts = vi.fn();
  const item = (label: string) => find((el) => !!el.props.onClick && [el.props.children].flat().includes(label));
  const stickerInput = () => find((el) => el.props['data-sticker-input'] !== undefined);
  const pick = async (name: string) => { call(stickerInput(), 'onChange', { target: { files: [file(name)], value: 'x' } }); await settle(); };
  const draft = () => (composerTools ? (row()?.props.drafts as MediaDraft[])[0] : find((el) => !!(el.props.draft as MediaDraft | undefined)?.mediaUrl)?.props.draft as MediaDraft | undefined);
  const sendOne = async () => { if (composerTools) await send(); else { call(find((el) => !!el.props.draft), 'onSend'); await settle(); } };
  const record = async () => {
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: vi.fn() } });
    vi.stubGlobal('AudioContext', class {});
    vi.stubGlobal('setInterval', vi.fn());
    call(item('Inbox.composer.voiceNote'), 'onClick');
    await settle();
    call(find((el) => el.props.title === 'Inbox.composer.stopAndAttach'), 'onClick');
    await settle();
  };

  it('offers a contact card and a sticker, and sends the sticker and a recording as what they are', async () => {
    draw({ composerTools, onSendContacts });
    expect([!!item('Inbox.extras.contactCard'), !!item('Inbox.extras.sticker')]).toEqual([true, true]);
    await pick('cat.png');
    expect(draft()).toMatchObject({ kind: 'image', sticker: true, filename: 'sticker.webp' });
    await sendOne();
    expect(onSendMedia.mock.calls[0][0]).toMatchObject({ kind: 'image', sticker: true, caption: undefined, path: 'account-acc/sticker.webp' });
    await record();
    await sendOne();
    expect(onSendMedia.mock.calls[1][0]).toMatchObject({ kind: 'audio', voice: true });
  });

  it('says why a file cannot be a sticker, and uploads nothing', async () => {
    draw({ composerTools, onSendContacts });
    await pick('moving.webp');
    await pick('no-webp.png');
    expect(h.error.mock.calls).toEqual([['Inbox.extras.refused.sticker_too_large', { description: 'moving.webp' }], ['Inbox.extras.stickerNeedsWebp', { description: 'no-webp.png' }]]);
    expect(h.upload).not.toHaveBeenCalled();
  });

  it('sends the cards with the quoted message', () => {
    draw({ composerTools, onSendContacts, replyTo: { id: 'm1', authorLabel: '', preview: '' } });
    const payload = { contacts: [{ contact_id: 'x' }], cards: [] };
    call(find((el) => el.type === ContactCardDialog), 'onSend', payload);
    expect(onSendContacts).toHaveBeenCalledWith(payload, 'm1');
    expect(props.onClearReply).toHaveBeenCalled();
  });

  it('off: no card, no sticker, and a recording goes as plain audio', async () => {
    draw({ composerTools });
    expect([item('Inbox.extras.contactCard'), item('Inbox.extras.sticker'), stickerInput(), find((el) => el.type === ContactCardDialog)]).toEqual([null, null, null, null]);
    await record();
    await sendOne();
    expect(onSendMedia.mock.calls[0][0]).not.toHaveProperty('voice');
  });
});

describe('the customer sees "typing" (A02, 209)', () => {
  it('while a reply is written, never for a note, an empty box or with the switch off', () => {
    type('Hel');
    expect(h.typing).not.toHaveBeenCalled();
    draw({ customerTyping: true });
    type(' ');
    expect(h.typing).not.toHaveBeenCalled();
    type('Hello');
    expect(h.typing.mock.calls).toEqual([['c1']]);
    call(find((el) => el.props.value === 'reply' && !!el.props.onValueChange), 'onValueChange', 'note');
    draw();
    type('For the team');
    expect(h.typing).toHaveBeenCalledOnce();
  });
});

describe('switch off: the composer is as before', () => {
  beforeEach(() => { h.cells = []; draw({ composerTools: false }); });

  it('has no drop, paste, draft row or link card, and one file at a time', async () => {
    expect(['onDrop', 'onPaste', 'onDragOver'].map((name) => tree.props[name])).toEqual([undefined, undefined, undefined]);
    const input = () => find((el) => el.type === 'input' && el.props.type === 'file');
    expect(input()!.props.multiple).toBe(false);
    for (const picked of [[file('a.png'), file('b.png')], [file('c.png')]]) {
      call(input(), 'onChange', { target: { files: picked, value: 'x' } });
      await settle();
    }
    // The second pick replaces the first, whose upload is deleted.
    const single = find((el) => !!(el.props.draft as MediaDraft | undefined)?.mediaUrl)!;
    expect([row(), (single.props.draft as MediaDraft).filename, h.upload.mock.calls.length]).toEqual([null, 'c.png', 2]);
    expect(h.remove.mock.calls).toEqual([['chat-media', 'account-acc/a.png']]);
    call(single, 'onSend');
    draw();
    expect(onSendMedia).toHaveBeenCalledOnce();
    expect(find((el) => el.type === 'textarea')).not.toBeNull();
  });

  it('asks for no preview, sends text with the three old arguments and ignores a saved reply\'s files', async () => {
    vi.useFakeTimers();
    call(find((el) => el.type === QuickReplyPicker), 'onPick',
      { id: 'q', kind: 'text', title: 'x', content_text: 'https://example.com', files: [{ id: 'f', url: '/f', kind: 'image', filename: 'f', content_type: 'image/png', byte_size: 1 }] });
    draw();
    await vi.advanceTimersByTimeAsync(2000);
    await send();
    expect(h.fetch).not.toHaveBeenCalled();
    expect([onSend.mock.calls, onSendMedia.mock.calls]).toEqual([[['https://example.com', undefined, undefined]], []]);
  });
});
