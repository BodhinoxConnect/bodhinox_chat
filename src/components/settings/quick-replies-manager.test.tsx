// A02 (234, 200, 214, 232): files and audience in the saved reply editor, what the lists show, starred and recent templates
// in the picker, and that nothing changes while the switch is off. No DOM in the unit suite: a component is called as a
// function, its state lives in `h.cells` by call order (as in message-composer.tools.test.tsx).
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Cell = { value?: unknown; deps?: unknown[] };
const h = vi.hoisted(() => ({
  on: false, tools: true, cells: [] as Cell[], next: 0, dirty: false, effects: [] as (() => unknown)[],
  fetch: vi.fn(), error: vi.fn(), success: vi.fn(), templates: [] as unknown[],
}));
vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  const cell = () => (h.cells[h.next++] ??= {});
  const same = (c: Cell, deps?: unknown[]) => !!deps && !!c.deps && deps.every((d, i) => Object.is(d, c.deps![i]));
  const memo = (make: () => unknown, deps: unknown[]) => {
    if (!h.on) return actual.useMemo(make, deps);
    const c = cell();
    if (!same(c, deps)) { c.value = make(); c.deps = deps; }
    return c.value;
  };
  const hooks = {
    useState: (initial: unknown) => {
      if (!h.on) return actual.useState(initial);
      const c = cell();
      if (!('value' in c)) c.value = typeof initial === 'function' ? initial() : initial;
      return [c.value, (value: unknown) => {
        const next = typeof value === 'function' ? value(c.value) : value;
        if (!Object.is(next, c.value)) { c.value = next; h.dirty = true; }
      }];
    },
    useRef: (initial: unknown) => {
      if (!h.on) return actual.useRef(initial);
      return (cell().value ??= { current: initial });
    },
    useMemo: memo,
    useCallback: (fn: () => unknown, deps: unknown[]) => memo(() => fn, deps),
    useEffect: (run: () => unknown, deps?: unknown[]) => {
      if (!h.on) return actual.useEffect(run as () => void, deps);
      const c = cell();
      if (same(c, deps)) return;
      c.deps = deps;
      h.effects.push(run);
    },
  };
  return { ...actual, ...hooks, default: { ...actual, ...hooks } };
});
vi.mock('next-intl', () => {
  const tr = (ns: string) => (key: string, values?: Record<string, unknown>) => `${ns}.${key}${values ? `:${Object.values(values).join()}` : ''}`;
  const made = new Map<string, ReturnType<typeof tr>>();
  return { useTranslations: (ns: string) => made.get(ns) ?? made.set(ns, tr(ns)).get(ns)! };
});
vi.mock('sonner', () => ({ toast: { error: h.error, success: h.success } }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ account: { name: 'Shop' }, canSendMessages: true }) }));
vi.mock('@/hooks/use-workspace-channels', () => ({ useWorkspaceChannels: () => ({ data: h.tools ? { composerTools: true } : {} }) }));
vi.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => async () => true }));
vi.mock('@/components/inbox/media-library/media-picker', () => ({ MediaPicker: () => null }));
vi.mock('@/lib/auth/client', () => ({ authFetch: h.fetch }));
vi.mock('@/lib/data/client', () => ({ createClient: () => ({
  auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) },
  from: () => ({ select: () => ({ eq: () => ({ order: async () => ({ data: h.templates, error: null }) }) }) }),
}) }));

import { MediaPicker } from '@/components/inbox/media-library/media-picker';
import { SlashQuickReplies } from '@/components/inbox/composer-extras';
import { FavouriteToggle } from '@/components/inbox/quick-replies/favourite-toggle';
import { QuickReplyLine } from '@/components/inbox/quick-replies/reply-details';
import { TemplatePicker } from '@/components/inbox/template-picker';
import { orderTemplates, reportTemplateUsed } from '@/components/inbox/template-state';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Textarea } from '@/components/ui/textarea';
import { Input } from '@/components/ui/input';
import type { MessageTemplate, QuickReply, QuickReplyFile } from '@/types';
import { QuickRepliesManager } from './quick-replies-manager';
import { moveFile, QuickReplyFilesField } from './quick-reply-files-field';

type Any = Record<string, unknown> & { children?: ReactNode };
type El = ReactElement<Any>;
let tree: El;
let component: () => ReactNode;
function draw() {
  for (let i = 0; i < 20; i++) {
    h.dirty = false; h.next = 0; h.on = true;
    tree = component() as El;
    h.on = false;
    for (const run of h.effects.splice(0)) run();
    if (!h.dirty) return;
  }
  throw new Error('keeps drawing itself');
}
const settle = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); draw(); };
const open = async (make: () => ReactNode) => { component = make; draw(); await settle(); };
function all(node: ReactNode, match: (el: El) => boolean, out: El[] = []): El[] {
  if (Array.isArray(node)) node.forEach((child) => all(child, match, out));
  else if (isValidElement<Any>(node)) { if (match(node)) out.push(node); all(node.props.children, match, out); }
  return out;
}
const find = (match: (el: El) => boolean) => all(tree, match)[0];
const call = (el: El, name: string, ...args: unknown[]) => { const r = (el.props[name] as (...a: unknown[]) => unknown)(...args); draw(); return r; };
const textOf = (node: ReactNode): string => Array.isArray(node) ? node.map(textOf).join('') : isValidElement<Any>(node) ? textOf(node.props.children) : typeof node === 'string' ? node : '';
const button = (label: string) => find((el) => !!el.props.onClick && (el.props['aria-label'] === label || textOf(el.props.children) === label));

const file = (id: string, extra: Partial<QuickReplyFile> = {}): QuickReplyFile =>
  ({ id, url: `/m/${id}`, kind: 'image', filename: `${id}.png`, content_type: 'image/png', byte_size: 1, ...extra });
const reply = (extra: Partial<QuickReply>): QuickReply =>
  ({ id: 'r1', account_id: 'a', user_id: 'u1', title: 'Hours', kind: 'text', content_text: 'Open at 9', files: [], owner_user_id: null, created_at: '', updated_at: '', ...extra });
const answer = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body });
let replies: QuickReply[] = [];
const saved = () => h.fetch.mock.calls.filter(([, init]) => init?.method).map(([url, init]) => [init.method, url, JSON.parse(init.body)]);

beforeEach(() => {
  h.cells = []; h.effects = []; h.tools = true; replies = [];
  vi.clearAllMocks();
  h.fetch.mockImplementation(async (_url: string, init?: RequestInit) => (init?.method ? answer({}) : answer({ quick_replies: replies })));
});

describe('saved reply editor', () => {
  const field = () => find((el) => el.type === QuickReplyFilesField);
  const audience = () => find((el) => el.type === SegmentedControl && el.props['aria-label'] === 'SettingsRedesign.quickReplies.audience');
  const save = () => button('Settings.quickReplies.save');
  const create = async () => { await open(QuickRepliesManager); call(button('Settings.quickReplies.new'), 'onClick'); };
  const name = (value: string) => call(find((el) => el.type === Input && el.props['aria-label'] === 'Settings.quickReplies.nameLabel'), 'onChange', { target: { value } });

  it('saves a private reply that holds only files, in their order; without text or file there is no Save', async () => {
    await create();
    name('Menu');
    expect(save().props.disabled).toBe(true);
    call(field(), 'onChange', [file('b'), file('a')]);
    expect(save().props.disabled).toBe(false);
    call(audience(), 'onValueChange', 'me');
    call(save(), 'onClick');
    await settle();
    expect(saved()).toEqual([['POST', '/api/quick-replies', { title: 'Menu', kind: 'text', content_text: '', file_ids: ['b', 'a'], private: true }]]);
    expect(field()).toBeUndefined();
  });

  it('is for the whole team unless the member chooses otherwise', async () => {
    await create();
    name('Menu');
    call(find((el) => el.type === Textarea), 'onChange', { target: { value: 'Hi' } });
    call(save(), 'onClick');
    expect(saved()[0][2]).toMatchObject({ file_ids: [], private: false });
  });

  it('an edit keeps a file that left the library, and says nothing of the audience until the owner shares it', async () => {
    replies = [reply({ owner_user_id: 'u1', files: [file('gone', { available: false })] })];
    await open(QuickRepliesManager);
    call(button('Settings.quickReplies.edit'), 'onClick');
    call(save(), 'onClick');
    await settle();
    call(button('Settings.quickReplies.edit'), 'onClick');
    call(audience(), 'onValueChange', 'team');
    call(save(), 'onClick');
    const body = { title: 'Hours', kind: 'text', content_text: 'Open at 9', file_ids: ['gone'] };
    expect(saved()).toEqual([['PATCH', '/api/quick-replies/r1', body], ['PATCH', '/api/quick-replies/r1', { ...body, private: false }]]);
  });

  it('a shared reply cannot be made private', async () => {
    replies = [reply({})];
    await open(QuickRepliesManager);
    call(button('Settings.quickReplies.edit'), 'onClick');
    expect(audience()).toBeUndefined();
    call(save(), 'onClick');
    expect(saved()[0][2]).not.toHaveProperty('private');
  });

  it('says in the member\'s language that a chosen file left the library, and keeps the editor open', async () => {
    await create();
    name('Menu');
    call(field(), 'onChange', [file('a')]);
    h.fetch.mockResolvedValueOnce(answer({ error: 'x', code: 'file_not_found' }, 404));
    call(save(), 'onClick');
    await settle();
    expect(h.error).toHaveBeenCalledWith('SettingsRedesign.quickReplies.filesChanged');
    expect(field()).toBeDefined();
  });

  it('switch off: no files, no audience, the old request, and text is needed', async () => {
    h.tools = false;
    replies = [reply({ files: [file('a')], owner_user_id: 'u1' })];
    await open(QuickRepliesManager);
    expect(find((el) => el.type === QuickReplyLine)).toBeUndefined();
    call(button('Settings.quickReplies.edit'), 'onClick');
    expect([field(), audience()]).toEqual([undefined, undefined]);
    call(save(), 'onClick');
    expect(saved()[0][2]).toEqual({ title: 'Hours', kind: 'text', content_text: 'Open at 9' });
    await settle();
    call(button('Settings.quickReplies.edit'), 'onClick');
    call(find((el) => el.type === Textarea), 'onChange', { target: { value: ' ' } });
    expect(save().props.disabled).toBe(true);
  });
});

describe('the files in the editor', () => {
  const onChange = vi.fn();
  const show = (files: QuickReplyFile[]) => open(() => QuickReplyFilesField({ files, onChange }));

  it('adds a library file once, five at most', async () => {
    await show([file('a')]);
    const pick = (id: string) => call(find((el) => el.type === MediaPicker), 'onPick', { id, kind: 'audio', filename: `${id}.mp3`, url: '', content_type: '' });
    pick('a');
    expect(onChange).not.toHaveBeenCalled();
    pick('v');
    expect(onChange).toHaveBeenCalledWith([file('a'), { id: 'v', kind: 'audio', filename: 'v.mp3' }]);
    await show(['1', '2', '3', '4', '5'].map((id) => file(id)));
    const add = button('SettingsRedesign.quickReplies.addFile');
    expect(add.props['aria-disabled']).toBe(true);
    call(add, 'onClick');
    expect(find((el) => el.type === MediaPicker).props.open).toBe(false);
  });

  it('moves and removes with named buttons, and tells a screen reader the new place', async () => {
    const files = [file('a'), file('b')];
    await show(files);
    call(button('SettingsRedesign.quickReplies.fileUp:a.png'), 'onClick');
    expect(onChange).not.toHaveBeenCalled();
    call(button('SettingsRedesign.quickReplies.fileUp:b.png'), 'onClick');
    expect(onChange).toHaveBeenLastCalledWith([files[1], files[0]]);
    expect(textOf(find((el) => el.props.role === 'status'))).toBe('SettingsRedesign.quickReplies.fileMoved:b.png,1,2');
    call(button('Inbox.composer.removeFile:a.png'), 'onClick');
    expect(onChange).toHaveBeenLastCalledWith([files[1]]);
    expect(moveFile([1, 2, 3], 0, 1)).toEqual([2, 1, 3]);
  });

  it('says that a file is no longer available', async () => {
    await show([file('a', { available: false }), file('b')]);
    expect(all(tree, (el) => textOf(el.props.children) === 'SettingsRedesign.quickReplies.fileGone')).toHaveLength(1);
  });
});

describe('saved replies in the lists', () => {
  const line = (extra: Partial<QuickReply>) => renderToStaticMarkup(<QuickReplyLine qr={reply(extra)} />);
  const slash = (qr: QuickReply, composerTools?: boolean) =>
    renderToStaticMarkup(<SlashQuickReplies id="s" items={[qr]} query="" activeIndex={0} onPick={() => {}} onHover={() => {}} composerTools={composerTools} />);

  it('shows the text with the number of files, or their names, and no empty line', () => {
    expect(line({ files: [file('a'), file('b')] })).toMatch(/Open at 9.*fileCount:2/);
    expect(line({ content_text: null, files: [file('a'), file('b')] })).toContain('a.png, b.png');
    expect(line({ content_text: null, files: [file('a', { available: false })] })).toContain('filesGone');
    expect(line({ content_text: null })).toBe('');
  });

  it('marks a private reply only while the switch is on', () => {
    const qr = reply({ owner_user_id: 'u1', files: [file('a')] });
    expect(slash(qr, true)).toMatch(/audienceMe.*fileCount:1/);
    expect(slash(qr)).not.toMatch(/audienceMe|fileCount/);
    expect(slash(qr)).toBe(slash(reply({})));
  });
});

describe('templates', () => {
  const tpl = (id: string, extra: Partial<MessageTemplate> = {}) => ({ id, name: id, category: 'MARKETING', language: 'en', body_text: `Body ${id}`, status: 'APPROVED', ...extra }) as MessageTemplate;
  const names = () => all(tree, (el) => 'data-template-row' in el.props).map((el) => textOf(all(el, (p) => p.type === 'p')[0]));
  const headings = () => all(tree, (el) => el.type === 'h3').map(textOf);
  const picker = () => TemplatePicker({ open: true, onOpenChange: () => {}, onSelect: () => {} });

  it('puts starred ones first, then the last five used, each once, and skips what is not listed', () => {
    const listed = 'abcdefgh'.split('').map((id) => tpl(id));
    const rows = orderTemplates(listed, { starred: ['h', 'x', 'b'], recent: ['x', 'b', 'c', 'd', 'e', 'f', 'g'] });
    expect(rows.map((row) => `${row.section[0]}:${row.template.id}`)).toEqual(['s:h', 's:b', 'r:c', 'r:d', 'r:e', 'r:f', 'a:a', 'a:g']);
  });

  it('shows no template before the stars are read, then stars one and takes it back when the server refuses', async () => {
    h.templates = [tpl('a'), tpl('b')];
    let read!: (value: unknown) => void;
    h.fetch.mockReturnValueOnce(new Promise((done) => { read = done; }));
    await open(picker);
    expect(names()).toEqual([]);
    read(answer({ starred: [], recent: [] }));
    await settle();
    expect([names(), headings()]).toEqual([['a', 'b'], []]);
    h.fetch.mockResolvedValueOnce(answer({}, 500));
    const star = (i: number) => call(all(tree, (el) => el.type === FavouriteToggle)[i], 'onToggle', true);
    star(1);
    expect(names()).toEqual(['b', 'a']);
    expect(headings()).toEqual(['Inbox.composer.quickRepliesFavourites', 'Inbox.templatePicker.allTemplates']);
    await settle();
    expect([names(), h.error.mock.calls.length]).toEqual([['a', 'b'], 1]);
    expect(saved()).toEqual([['PUT', '/api/whatsapp/templates/state', { template_id: 'b', starred: true }]]);
  });

  it('is the plain list, with nothing read, while the switch is off, and plain when the read fails', async () => {
    h.templates = [tpl('a'), tpl('b')];
    h.tools = false;
    await open(picker);
    expect([names(), h.fetch.mock.calls.length, find((el) => el.type === FavouriteToggle)]).toEqual([['a', 'b'], 0, undefined]);
    h.cells = []; h.tools = true;
    h.fetch.mockResolvedValueOnce(answer({}, 500));
    await open(picker);
    expect([names(), find((el) => el.type === FavouriteToggle)]).toEqual([['a', 'b'], undefined]);
  });

  it('shows the normal order after 2 seconds when the stars do not come, and drops a late answer', async () => {
    vi.useFakeTimers();
    try {
      h.templates = [tpl('a'), tpl('b')];
      let read!: (value: unknown) => void;
      h.fetch.mockReturnValueOnce(new Promise((done) => { read = done; }));
      await open(picker);
      vi.advanceTimersByTime(1900);
      await settle();
      expect(names()).toEqual([]);
      vi.advanceTimersByTime(100);
      await settle();
      expect(names()).toEqual(['a', 'b']);
      read(answer({ starred: ['b'], recent: [] }));
      await settle();
      expect(names()).toEqual(['a', 'b']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports a use, and a failed report disturbs nobody', async () => {
    await reportTemplateUsed('a');
    expect(saved()).toEqual([['PUT', '/api/whatsapp/templates/state', { template_id: 'a', used: true }]]);
    h.fetch.mockRejectedValueOnce(new Error('offline'));
    await expect(reportTemplateUsed('a')).resolves.toBeUndefined();
    expect(h.error).not.toHaveBeenCalled();
  });
});
