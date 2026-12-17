// v1.3-g: the Polish menu, when a rewrite may replace the draft, and browser dictation. No DOM here: the menu
// is drawn with inline menu parts and the recogniser is a fake.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
vi.mock('@/components/ui/dropdown-menu', () => {
  const Pass = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
  const Item = ({ children, disabled }: { children?: React.ReactNode; disabled?: boolean }) => <button disabled={disabled}>{children}</button>;
  return { DropdownMenuGroup: Pass, DropdownMenuItem: Item, DropdownMenuLabel: Pass, DropdownMenuSeparator: () => <hr />,
    DropdownMenuSub: Pass, DropdownMenuSubContent: Pass, DropdownMenuSubTrigger: Item };
});

import en from '../../../../messages/en.json';
import { DictateButton, NO_REWRITE, parseOffer, RewriteMenuItems, settleRewrite, type RewriteState } from './ai-rewrite';
import { appendPhrase, startDictation, type Recognition } from './dictation';

const noop = () => {};
const render = (node: React.ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={{ AiStudio: { rewrite: en.AiStudio.rewrite } }} timeZone="UTC">{node}</NextIntlClientProvider>);
const state = (over: Partial<RewriteState> = {}): RewriteState => ({ ...NO_REWRITE, available: true, busy: false, canUndo: false, run: async () => {}, undo: noop, ...over });
const menu = (over: Partial<RewriteState>, draft = 'helo') => render(<RewriteMenuItems state={state(over)} draft={draft} />);

describe('RewriteMenuItems', () => {
  it('is absent when Polish is not available', () => {
    expect(menu({ available: false })).toBe('');
  });

  it('lists the five actions, the brand tone only when set, and the saved prompts as text', () => {
    const plain = menu({});
    for (const label of ['Fix grammar', 'Shorter', 'Simpler', 'Friendlier', 'More formal']) expect(plain).toContain(label);
    expect(plain).not.toContain('Brand tone');
    expect(plain).not.toContain('disabled');
    const full = menu({ brandTone: true, prompts: [{ id: 'p1', label: '<b>Remind</b>' }] });
    expect(full).toContain('Brand tone');
    expect(full).toContain('&lt;b&gt;Remind&lt;/b&gt;');
  });

  it.each([['  ', 'Write a message first.'], ['x'.repeat(2001), 'up to 2000 characters']])('is disabled, with the reason, for draft %#', (draft, hint) => {
    const html = menu({ brandTone: true, prompts: [{ id: 'p1', label: 'Remind' }] }, draft);
    expect(html).toContain(hint);
    expect(html.match(/<button disabled/g)).toHaveLength(7);
  });

  it('offers Undo only while the polished text is untouched', () => {
    expect(menu({})).not.toContain('Undo polish');
    expect(menu({ canUndo: true })).toContain('Undo polish');
  });
});

describe('parseOffer', () => {
  it('reads an answer it does not know as nothing offered', () => {
    for (const body of [null, {}, { ok: 'true', prompts: 'x' }]) expect(parseOffer(body)).toEqual(NO_REWRITE);
    expect(parseOffer({ ok: true, dictation: true, brand_tone: true, prompts: [{ id: 'a', label: 'b', instruction: 'c' }, { id: 1 }] }))
      .toEqual({ available: true, dictation: true, brandTone: true, prompts: [{ id: 'a', label: 'b' }] });
  });
});

describe('settleRewrite', () => {
  it('replaces only the text it was made from, in the same chat', () => {
    const asked = { conversationId: 'c1', text: 'helo' };
    expect(settleRewrite(asked, { conversationId: 'c1', text: 'helo' })).toBe('replace');
    expect(settleRewrite(asked, { conversationId: 'c1', text: 'helo there' })).toBe('changed');
    expect(settleRewrite(asked, { conversationId: 'c2', text: 'helo' })).toBe('drop');
  });
});

describe('dictation', () => {
  let made: FakeRecognition[] = [];
  class FakeRecognition implements Recognition {
    lang = ''; continuous = false; interimResults = true;
    onresult: Recognition['onresult'] = null; onerror: Recognition['onerror'] = null; onend: Recognition['onend'] = null;
    start = vi.fn(); stop = vi.fn(() => this.onend?.()); abort = vi.fn();
    constructor() { made.push(this); }
  }
  const phrase = (transcript: string, isFinal = true) => ({ isFinal, 0: { transcript } });
  const begin = () => {
    const opts = { lang: 'hi', onText: vi.fn(), onEnd: vi.fn(), onError: vi.fn() };
    const dictation = startDictation(FakeRecognition, opts);
    return { ...opts, dictation, recognition: made.at(-1)! };
  };
  afterEach(() => { made = []; vi.unstubAllGlobals(); });

  it('shows the button only where it is allowed and the browser can', () => {
    const button = (enabled: boolean) => render(<DictateButton enabled={enabled} disabled={false} onText={noop} />);
    expect(button(true)).toBe('');
    vi.stubGlobal('window', { webkitSpeechRecognition: FakeRecognition });
    expect(button(false)).toBe('');
    expect(button(true)).toContain('aria-pressed="false"');
    expect(button(true)).toContain('may send the audio to its speech service');
    expect(made).toHaveLength(0);
  });

  it('adds finished phrases only, from the first new one', () => {
    const { recognition, onText } = begin();
    expect(recognition).toMatchObject({ lang: 'hi', continuous: true, interimResults: false });
    expect(recognition.start).toHaveBeenCalledOnce();
    recognition.onresult!({ resultIndex: 1, results: [phrase('old'), phrase(' new one '), phrase('maybe', false), phrase('  ')] });
    expect(onText.mock.calls).toEqual([['new one']]);
    expect(appendPhrase('', 'hi')).toBe('hi');
    expect(appendPhrase('Hello', 'there')).toBe('Hello there');
    expect(appendPhrase('Hello\n', 'there')).toBe('Hello\nthere');
  });

  it('reports a refused microphone, stays quiet about silence, and ends on stop', () => {
    const { recognition, onError, onEnd, dictation } = begin();
    recognition.onerror!({ error: 'no-speech' });
    recognition.onerror!({ error: 'aborted' });
    expect(onError).not.toHaveBeenCalled();
    recognition.onerror!({ error: 'not-allowed' });
    recognition.onerror!({ error: 'network' });
    expect(onError.mock.calls).toEqual([['denied'], ['failed']]);
    dictation.stop();
    expect(onEnd).toHaveBeenCalledOnce();
  });

  it('reports nothing more once disposed (another chat is open)', () => {
    const { recognition, dictation } = begin();
    dictation.dispose();
    expect(recognition.abort).toHaveBeenCalledOnce();
    expect([recognition.onresult, recognition.onend, recognition.onerror]).toEqual([null, null, null]);
  });
});
