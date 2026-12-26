// ca2-d Settings › AI phone calls, the names to hear and say: add, change, remove, the limit, saving and each refusal.
// There is no DOM here: the form is called as a function with its own small state, and its real handlers are used.
import type { ReactElement, ReactNode } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';

type Draft = { dirty: boolean; saving: boolean; save: () => Promise<void>; discard: () => void };
const h = vi.hoisted(() => ({ state: [] as unknown[], at: 0, authFetch: vi.fn(), success: vi.fn(), error: vi.fn(), draft: null as unknown, focused: [] as string[] }));
vi.mock('react', async (original) => ({
  ...await original<typeof import('react')>(),
  useEffect: () => {},
  useState: (initial: unknown) => {
    const at = h.at++;
    if (!(at in h.state)) h.state[at] = typeof initial === 'function' ? (initial as () => unknown)() : initial;
    return [h.state[at], (next: unknown) => {
      h.state[at] = typeof next === 'function' ? (next as (old: unknown) => unknown)(h.state[at]) : next;
      if (at === 4 && next) h.focused.push((next as { id: string }).id);
    }];
  },
}));
vi.mock('next-intl', () => ({ useTranslations: () => (key: string, values?: object) => (values ? `${key} ${Object.values(values).join()}` : key) }));
vi.mock('sonner', () => ({ toast: { success: h.success, error: h.error } }));
vi.mock('@/lib/auth/client', () => ({ authFetch: h.authFetch }));
vi.mock('@/components/settings/settings-draft', () => ({ useSettingsDraft: (section: string, draft: object) => { h.draft = { section, ...draft }; } }));

import type { VoiceWord } from '@/lib/voice/words';
import { VoiceWordsForm } from './voice-words';

type Props = Record<string, unknown> & { children?: ReactNode };
let initial: VoiceWord[];
function form(): Props[] {
  h.at = 0;
  const found: Props[] = [];
  const walk = (node: ReactNode): void => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== 'object' || !('props' in node)) return;
    const { props } = node as ReactElement<Props>;
    found.push(props);
    walk(props.children);
  };
  walk(VoiceWordsForm({ initial: { words: initial, version: 'v1' } }));
  return found;
}
const draft = () => { form(); return h.draft as Draft; };
const byId = (id: string) => form().find((props) => props.id === id)!;
const type = (id: string, value: string) => (byId(id).onChange as (e: object) => void)({ target: { value } });
const press = (props: Props) => (props.onClick as () => void)();
const remove = (i: number) => press(form().filter((props) => 'data-voice-word-remove' in props)[i]);
const answer = (status: number, body: unknown) => h.authFetch.mockResolvedValueOnce(new Response(JSON.stringify(body), { status }));
const sent = () => JSON.parse(h.authFetch.mock.calls.at(-1)![1].body);

beforeEach(() => {
  vi.resetAllMocks();
  Object.assign(h, { state: [], focused: [], draft: null });
  initial = [{ word: 'Asha Traders', say: { 'hi-IN': 'आशा ट्रेडर्स' } }];
});

it('adds, changes and removes names, moves the focus, and saves the whole list', async () => {
  expect(draft()).toMatchObject({ section: 'voice:words', dirty: false });
  press(byId('voice-words-add'));
  type('voice-word-1-word', 'Mira');
  type('voice-word-1-te-IN', 'మీరా');
  type('voice-word-1-en-IN', '  ');
  type('voice-word-0-hi-IN', '');
  expect(draft().dirty).toBe(true);
  const words = [{ word: 'Asha Traders', say: {} }, { word: 'Mira', say: { 'te-IN': 'మీరా' } }];
  answer(200, { words, version: 'v2' });
  await draft().save();
  expect(h.authFetch.mock.calls[0]).toEqual(['/api/voice/words', expect.objectContaining({ method: 'PUT' })]);
  expect(sent()).toEqual({ words, version: 'v1' });
  expect(h.success).toHaveBeenCalledWith('saved');
  expect(draft()).toMatchObject({ dirty: false, saving: false });
  remove(0);
  expect(byId('voice-word-1-word').value).toBe('Mira');
  expect(h.focused).toEqual(['voice-word-1-word', 'voice-words-add']);
  answer(200, { words: words.slice(1), version: 'v3' });
  await draft().save();
  expect(sent()).toEqual({ words: words.slice(1), version: 'v2' });
});

it('gives every field a label, every row a number, and discards on request', () => {
  const all = form(), labels = all.map((props) => props.htmlFor).filter(Boolean);
  expect(all.filter((props) => 'onChange' in props).map((props) => props.id)).toEqual(labels);
  expect(labels).toHaveLength(4);
  expect(all.find((props) => props.role === 'group')!['aria-label']).toBe('entry 1');
  expect(all.find((props) => 'data-voice-word-remove' in props)!['aria-label']).toBe('remove 1');
  type('voice-word-0-word', 'x');
  draft().discard();
  expect(draft().dirty).toBe(false);
});

it('stops at 30 names and says so', () => {
  initial = Array.from({ length: 29 }, (_, i) => ({ word: `Name ${i}`, say: {} }));
  expect(byId('voice-words-add').disabled).toBe(false);
  press(byId('voice-words-add'));
  expect(byId('voice-words-add').disabled).toBe(true);
  expect(form().some((props) => props.role === 'status' && props.children === 'full 30')).toBe(true);
});

it.each([['word', 'word_protected', 40], ['te-IN', 'say_invalid', 60]])('shows a refused %s at its own field, keeps what was typed, and clears it with the next change', async (name, code, max) => {
  initial = [...initial, { word: 'AI', say: { 'te-IN': '5' } }];
  type('voice-word-0-word', 'Asha');
  answer(400, { error: code, code, index: 1, field: name });
  await draft().save();
  const id = `voice-word-1-${name}`;
  expect(byId(id)).toMatchObject({ 'aria-invalid': true, 'aria-describedby': `${id}-error` });
  expect(byId(`${id}-error`)).toMatchObject({ role: 'alert', children: `problems.${code} ${max}` });
  expect(byId('voice-word-0-word')).toMatchObject({ value: 'Asha', 'aria-invalid': undefined });
  expect(h.focused).toEqual([id]);
  expect(h.error).not.toHaveBeenCalled();
  type(id, 'Mira');
  expect(byId(id)['aria-invalid']).toBeUndefined();
});

const typed = () => byId('voice-word-0-word').value;
const loader = () => form().find((props) => 'onLoad' in props) as { onLoad: () => Promise<boolean> } | undefined;

it('when somebody else saved, keeps what was typed until the stored names are loaded, and saves on those', async () => {
  type('voice-word-0-word', 'Asha');
  expect(loader()).toBeUndefined();
  for (let i = 0; i < 2; i++) {
    answer(409, { code: 'changed_elsewhere' });
    await draft().save();
    expect(sent().version).toBe('v1');
    expect(typed()).toBe('Asha');
  }
  expect(h.error).not.toHaveBeenCalled();
  expect(h.focused).toEqual(['voice-words-load', 'voice-words-load']);
  // A failed read changes nothing.
  answer(500, {});
  expect(await loader()!.onLoad()).toBe(false);
  expect(h.error).toHaveBeenCalledWith('loadFailed');
  expect(typed()).toBe('Asha');
  answer(200, { words: [{ word: 'Mira', say: {} }], version: 'v2' });
  expect(await loader()!.onLoad()).toBe(true);
  expect(typed()).toBe('Mira');
  expect(loader()).toBeUndefined();
  expect(draft()).toMatchObject({ dirty: false, saving: false });
  type('voice-word-0-word', 'Mira B');
  answer(200, { words: [{ word: 'Mira B', say: {} }], version: 'v3' });
  await draft().save();
  expect(sent()).toMatchObject({ version: 'v2' });
});

it('moves the focus to a field that can take it after loading: the first name when the list is full', async () => {
  for (const [count, id] of [[29, 'voice-words-add'], [30, 'voice-word-0-word']] as const) {
    type('voice-word-0-word', `Asha ${count}`);
    answer(409, { code: 'changed_elsewhere' });
    await draft().save();
    answer(200, { words: Array.from({ length: count }, (_, i) => ({ word: `Name ${i}`, say: {} })), version: `v${count}` });
    await loader()!.onLoad();
    expect(h.focused.at(-1)).toBe(id);
    expect(byId(id).disabled).toBe(false);
  }
});

it('rescues a save whose reply was lost: the next one is refused, and loading shows the names that were stored', async () => {
  type('voice-word-0-word', 'Asha');
  h.authFetch.mockRejectedValueOnce(new Error('offline'));
  await draft().save();
  answer(409, { code: 'changed_elsewhere' });
  await draft().save();
  answer(200, { words: [{ word: 'Asha', say: {} }], version: 'v2' });
  await loader()!.onLoad();
  expect(typed()).toBe('Asha');
  expect(draft().dirty).toBe(false);
});

it.each([[402, { code: 'plan_required' }, 'planRequired'], [409, { code: 'voice_not_set_up' }, 'notSetUp'], [500, {}, 'saveFailed'], [0, {}, 'saveFailed']])(
  'after %s says why and keeps the names unsaved', async (status, body, text) => {
    type('voice-word-0-word', 'Asha');
    if (status) answer(status, body); else h.authFetch.mockRejectedValueOnce(new Error('offline'));
    await draft().save();
    expect(h.error).toHaveBeenCalledWith(text);
    expect(draft()).toMatchObject({ dirty: true, saving: false });
    expect(byId('voice-word-0-word').value).toBe('Asha');
  });
