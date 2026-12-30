// v3.3-d: the Instagram > Posts screens: making and changing a post (every kind, the limits, refusals, a version conflict, a double
// click), the list, a post that needs a look, and what members see. No DOM in the unit suite: a component is called as a function
// and its state lives in `h.cells` by call order (as in quick-replies-manager.test.tsx). The server is a mocked fetch.
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Cell = { value?: unknown; deps?: unknown[] };
const h = vi.hoisted(() => ({
  on: false, cells: [] as Cell[], next: 0, dirty: false, effects: [] as (() => unknown)[],
  fetch: vi.fn(), upload: vi.fn(), confirm: vi.fn(), success: vi.fn(), push: vi.fn(), replace: vi.fn(), setTimeZone: vi.fn(),
  admin: true, postParam: null as string | null, zone: 'Asia/Kolkata', savedZone: 'Asia/Kolkata' as string | null, closed: false,
  accounts: { accounts: [] as unknown[], state: 'ready', retry: () => {} },
}));
vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  const cell = () => (h.cells[h.next++] ??= {});
  const same = (c: Cell, deps?: unknown[]) => !!deps && !!c.deps && deps.every((d, i) => Object.is(d, c.deps![i]));
  const memo = (make: () => unknown, deps: unknown[]) => {
    const c = cell();
    if (!same(c, deps)) { c.value = make(); c.deps = deps; }
    return c.value;
  };
  const hooks = {
    useState: (initial: unknown) => {
      const c = cell();
      if (!('value' in c)) c.value = typeof initial === 'function' ? initial() : initial;
      return [c.value, (value: unknown) => {
        const next = typeof value === 'function' ? value(c.value) : value;
        if (!Object.is(next, c.value)) { c.value = next; h.dirty = true; }
      }];
    },
    useRef: (initial: unknown) => (cell().value ??= { current: initial }),
    useId: () => 'id',
    useMemo: memo,
    useCallback: (fn: () => unknown, deps: unknown[]) => memo(() => fn, deps),
    useEffect: (run: () => unknown, deps?: unknown[]) => {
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
  return { useLocale: () => 'en', useTranslations: (ns: string) => made.get(ns) ?? made.set(ns, tr(ns)).get(ns)! };
});
vi.mock('next/navigation', () => ({
  usePathname: () => '/instagram/posts', useRouter: () => ({ push: h.push, replace: h.replace }),
  useSearchParams: () => new URLSearchParams(h.postParam ? { post: h.postParam } : {}),
}));
vi.mock('sonner', () => ({ toast: { success: h.success, error: vi.fn() } }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ accountId: 'w1', access: null }) }));
vi.mock('@/hooks/use-area', () => ({ useAreaAccess: () => ({ isClosed: () => h.closed, isOpen: () => true }) }));
vi.mock('@/hooks/use-can', () => ({ useCan: () => h.admin }));
vi.mock('@/hooks/use-workspace-time', () => ({ useWorkspaceTime: () => ({ timeZone: h.zone, loaded: true, setTimeZone: h.setTimeZone, formatDate: (at: string) => `at ${at} ${h.zone}` }) }));
vi.mock('@/lib/broadcasts/campaign-client', () => ({ fetchWorkspaceTimeZone: async () => { if (!h.savedZone) throw new Error('down'); return h.savedZone; } }));
vi.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => h.confirm }));
vi.mock('@/components/analytics/builder/editor-fields', () => ({ useLeaveGuard: () => {} }));
vi.mock('@/components/inbox/media-library/media-picker', () => ({ MediaPicker: () => null }));
vi.mock('@/components/instagram/use-instagram-accounts', () => ({ useInstagramAccountsState: () => h.accounts }));
vi.mock('@/lib/auth/client', () => ({ authFetch: h.fetch, authUpload: h.upload }));

import en from '../../../../messages/en.json';
import { captionCounts, contentProblem, isMoving, maybePublished, shownStatus, timeProblem, uploadProblem, type PostKind, type PostView } from './post-api';
import { PostDetails } from './post-details';
import { FileThumb, PostFilesField } from './post-files';
import { PostSheet } from './post-sheet';
import { PostReason, PostStateBadge } from './post-state';
import { ERROR_CODES, REASON_CODES } from './post-texts';
import { PostRow, PostsList } from './posts-page';

type Any = Record<string, unknown> & { children?: ReactNode };
type El = ReactElement<Any>;
let tree: El;
let component: () => ReactNode;
function draw() {
  for (let i = 0; i < 20; i++) {
    h.dirty = false; h.next = 0;
    tree = component() as El;
    for (const run of h.effects.splice(0)) run();
    if (!h.dirty) return;
  }
  throw new Error('keeps drawing itself');
}
// Twice: what an answer changes can make the component ask again.
const settle = async () => { for (let round = 0; round < 2; round++) { for (let i = 0; i < 60; i++) await Promise.resolve(); draw(); } };
const open = async (make: () => ReactNode) => { h.cells = []; h.effects = []; component = make; draw(); await settle(); };
/** Every element the component made, also those it handed to another one (`action`, `primaryAction`). */
function all(node: unknown, match: (el: El) => boolean, out: El[] = []): El[] {
  if (Array.isArray(node)) node.forEach((child) => all(child, match, out));
  else if (isValidElement<Any>(node)) {
    if (match(node)) out.push(node);
    for (const value of [node.props.children, node.props.action, node.props.primaryAction]) all(value, match, out);
  }
  return out;
}
const find = (match: (el: El) => boolean) => all(tree, match)[0];
const byTest = (id: string) => find((el) => el.props['data-testid'] === id);
const of = (type: unknown) => find((el) => el.type === type);
const textOf = (node: ReactNode): string => Array.isArray(node) ? node.map(textOf).join('') : isValidElement<Any>(node) ? textOf(node.props.children) : typeof node === 'string' ? node : '';
const button = (label: string) => find((el) => typeof el.props.onClick === 'function' && textOf(el.props.children) === label);
const press = async (label: string) => { (button(label)!.props.onClick as () => void)(); await settle(); };
const texts = () => textOf(tree);

const answer = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body });
const post = (extra: Partial<PostView> = {}): PostView => ({
  id: 'p1', instagramAccountId: 'a1', accountUsername: 'shop', kind: 'picture', caption: 'Hello\nsecond line', shareToFeed: true, status: 'scheduled', version: 3,
  scheduledAt: '2027-01-05T04:30:00.000Z', publishedAt: null, permalink: null, reasonCode: null, createdBy: { id: 'u1', name: 'Asha' }, createdAt: '', updatedAt: '',
  files: [{ id: 'f1', mediaKind: 'picture', contentType: 'image/jpeg', byteSize: 10, width: 1080, height: 1080, altText: 'A cup' }], ...extra,
});
const NOW = new Date('2027-01-01T00:00:00.000Z');
const calls = () => h.fetch.mock.calls.filter(([, init]) => init?.method && init.method !== 'GET').map(([url, init]) => ({ url, method: init.method, body: JSON.parse(init.body) }));
const S = 'InstagramPosts.sheet.';
const D = 'InstagramPosts.details.';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  vi.clearAllMocks();
  Object.assign(h, { admin: true, postParam: null, zone: 'Asia/Kolkata', savedZone: 'Asia/Kolkata', closed: false });
  h.accounts = { accounts: [{ id: 'a1', username: 'shop', label: '@shop', status: 'active', publishAllowed: true }], state: 'ready', retry: vi.fn() };
  h.confirm.mockResolvedValue(true);
  h.fetch.mockResolvedValue(answer({ post: post() }, 201));
});
afterEach(() => { vi.useRealTimers(); });

describe('limits', () => {
  it('counts characters, hashtags and @names as the server does', () => {
    expect(captionCounts('Hi 👋 #sale ＃नमस्ते @shop, mail me@shop.in')).toMatchObject({ hashtags: 2, mentions: 1 });
    expect(captionCounts('👋👋').characters).toBe(2);
  });
  it('refuses a file before the upload', () => {
    const file = (type: string, size = 5, name = 'x') => ({ type, size, name });
    expect(uploadProblem('picture', file('image/png'))).toBeNull();
    expect(uploadProblem('reel', file('', 5, 'Clip.MOV'))).toBeNull();
    expect(uploadProblem('carousel', file('video/mp4', 100_000_000))).toBeNull();
    expect(uploadProblem('story', file('video/mp4', 100_000_001))).toBe('too_large');
    expect(uploadProblem('picture', file('image/jpeg', 16 * 1024 * 1024 + 1))).toBe('too_large');
    expect(uploadProblem('picture', file('video/mp4'))).toBe('file_kind');
    expect(uploadProblem('reel', file('image/png'))).toBe('file_kind');
    expect(uploadProblem('picture', file('image/heic', 5, 'a.heic'))).toBe('unsupported_type');
    expect(uploadProblem('picture', file('image/png', 0))).toBe('unreadable');
  });
  it('checks a post for its kind; a draft only for what Instagram never takes', () => {
    const picture = { mediaKind: 'picture' as const, width: 1080, height: 1080, altText: '' };
    const video = { mediaKind: 'video' as const, width: null, height: null, altText: '' };
    const check = (kind: PostKind, files: (typeof picture | typeof video)[], caption = '', draft = false) => contentProblem({ kind, files, caption }, draft);
    expect(check('picture', [picture])).toBeNull();
    expect(check('carousel', [picture, video])).toBeNull();
    expect(check('reel', [video])).toBeNull();
    expect(check('story', [picture], 'x'.repeat(3000))).toBeNull(); // the caption is not sent
    expect(check('picture', [])).toBe('file_count');
    expect(check('carousel', [picture])).toBe('file_count');
    expect(check('carousel', Array(11).fill(picture))).toBe('file_count');
    expect(check('picture', [video])).toBe('file_kind');
    expect(check('reel', [picture])).toBe('file_kind');
    expect(check('picture', [{ ...picture, height: 1920 }])).toBe('file_shape');
    expect(check('story', [{ ...picture, height: 1920 }])).toBeNull();
    expect(check('picture', [], '', true)).toBeNull();
    expect(check('picture', [], 'x'.repeat(2200), true)).toBeNull();
    expect(check('picture', [], 'x'.repeat(2201), true)).toBe('caption_too_long');
    expect(check('picture', [], '#a '.repeat(31), true)).toBe('too_many_hashtags');
    expect(check('picture', [], '@a '.repeat(21), true)).toBe('too_many_mentions');
    expect(check('picture', [{ ...picture, altText: 'x'.repeat(1001) }], '', true)).toBe('alt_text_too_long');
  });
  it('takes a time from now to 90 days ahead', () => {
    const in90 = new Date(NOW.getTime() + 90 * 86_400_000);
    expect(timeProblem(in90, NOW)).toBeNull();
    expect(timeProblem(new Date(in90.getTime() + 1), NOW)).toBe('time_too_far');
    expect(timeProblem(new Date(NOW.getTime() - 1), NOW)).toBe('time_past');
  });
  it('shows the server\'s own step as scheduled, and as publishing from its time on', () => {
    expect(shownStatus({ status: 'preparing', scheduledAt: '2027-01-01T00:10:00Z' }, NOW)).toBe('scheduled');
    expect(shownStatus({ status: 'preparing', scheduledAt: '2026-12-31T23:59:00Z' }, NOW)).toBe('publishing');
    expect(isMoving({ status: 'scheduled', scheduledAt: '2027-01-02T00:00:00Z' }, NOW)).toBe(false);
    expect(isMoving({ status: 'publishing', scheduledAt: null }, NOW)).toBe(true);
  });
  it('has an English text for every code', () => {
    for (const code of [...ERROR_CODES, 'generic']) expect(en.InstagramPosts.errors, code).toHaveProperty(code);
    for (const code of [...REASON_CODES, 'generic']) expect(en.InstagramPosts.reasons, code).toHaveProperty(code);
  });
});

describe('the sheet', () => {
  const props = { onClose: vi.fn(), onSaved: vi.fn(), onUnclear: vi.fn(), onShow: vi.fn() };
  const sheet = (of: PostView | null = null) => open(() => PostSheet({ post: of, start: {}, accounts: h.accounts as never, ...props }));
  const field = () => of(PostFilesField)!.props as never as Parameters<typeof PostFilesField>[0];
  const choose = async (label: string, value: string) => { (find((el) => el.props['aria-label'] === label)!.props.onValueChange as (v: string) => void)(value); await settle(); };
  const type = async (value: string) => { (find((el) => el.props.id === 'id-caption')!.props.onChange as (e: unknown) => void)({ target: { value } }); await settle(); };
  const pickTime = async (value: string) => { (find((el) => el.props.id === 'id-time')!.props.onChange as (v: string) => void)(value); await settle(); };
  const problem = () => textOf(byTest('post-problem'));
  let stored = 0;
  const add = async (...types: string[]) => {
    h.upload.mockImplementation(async (_path: string, file: File) => ({ status: 201, json: { media: { id: `m${++stored}`, mediaKind: file.type.startsWith('video') ? 'video' : 'picture', contentType: file.type, byteSize: 1, width: file.type.startsWith('video') ? null : 1080, height: file.type.startsWith('video') ? null : 1080 } } }));
    field().onAdd(types.map((mime, i) => new File(['x'], `file${i}`, { type: mime })));
    await settle();
  };
  beforeEach(() => { stored = 0; });

  it.each([
    ['picture', ['image/png'], [{ id: 'm1', alt_text: 'A red cup' }], 'Hi'],
    ['carousel', ['image/png', 'video/mp4'], [{ id: 'm1', alt_text: 'A red cup' }, { id: 'm2', alt_text: null }], 'Hi'],
    ['reel', ['video/mp4'], [{ id: 'm1', alt_text: null }], 'Hi'],
    ['story', ['image/png'], [{ id: 'm1', alt_text: null }], null],
  ] as const)('publishes a %s now, after one question', async (kind, types, files, caption) => {
    await sheet();
    await type('Hi');
    await choose(`${S}kind`, kind);
    await add(...types);
    field().onAltText(field().files[0].key, 'A red cup');
    await settle();
    await press(`${S}now`);
    expect(h.confirm).toHaveBeenCalledTimes(1);
    expect(h.confirm.mock.calls[0][0]).toMatchObject({ focusCancel: true });
    expect(calls()).toEqual([{ url: '/api/instagram/posts', method: 'POST', body: { instagram_account_id: 'a1', kind, caption, share_to_feed: true, files, mode: 'now' } }]);
    expect(props.onSaved).toHaveBeenCalledWith(expect.objectContaining({ id: 'p1' }), 'now');
  });

  it('publishes nothing when the question is answered with no', async () => {
    h.confirm.mockResolvedValue(false);
    await sheet();
    await add('image/png');
    await press(`${S}now`);
    expect(h.fetch).not.toHaveBeenCalled();
    expect(button(`${S}now`)!.props.disabled).toBe(false);
  });

  it('makes one post of a double click', async () => {
    await sheet();
    await add('image/png');
    const click = button(`${S}now`)!.props.onClick as () => void;
    click(); click();
    await settle();
    expect(calls()).toHaveLength(1);
  });

  it('a reel can stay out of the feed', async () => {
    await sheet();
    expect(find((el) => el.props['aria-labelledby'] === 'id-feed')).toBeUndefined();
    await choose(`${S}kind`, 'reel');
    await add('video/quicktime');
    (find((el) => el.props['aria-labelledby'] === 'id-feed')!.props.onCheckedChange as (on: boolean) => void)(false);
    await settle();
    await press(`${S}now`);
    expect(calls()[0].body.share_to_feed).toBe(false);
  });

  it('schedules in the workspace time zone without a question', async () => {
    await sheet();
    await add('image/png');
    await choose(`${S}when`, 'schedule');
    await press(`${S}schedule`);
    expect(problem()).toContain('errors.time_missing');
    await pickTime('2027-01-05T10:00');
    await press(`${S}schedule`);
    expect(h.confirm).not.toHaveBeenCalled();
    expect(calls()[0].body).toMatchObject({ mode: 'schedule', scheduled_at: '2027-01-05T04:30:00.000Z' });
  });

  it('refuses a time that passed, is too far, or was picked in a zone that is not the workspace\'s', async () => {
    await sheet();
    await add('image/png');
    await choose(`${S}when`, 'schedule');
    for (const [time, code] of [['2026-12-31T10:00', 'time_past'], ['2027-04-30T10:00', 'time_too_far']] as const) {
      await pickTime(time);
      await press(`${S}schedule`);
      expect(problem()).toContain(`errors.${code}`);
    }
    h.savedZone = 'Asia/Dubai';
    await pickTime('2027-01-05T10:00');
    await press(`${S}schedule`);
    expect(problem()).toContain('errors.zone_changed');
    expect(h.setTimeZone).toHaveBeenCalledWith('Asia/Dubai');
    h.savedZone = null;
    await press(`${S}schedule`);
    expect(problem()).toContain('errors.network');
    expect(h.fetch).not.toHaveBeenCalled();
  });

  it('saves an unfinished draft', async () => {
    await sheet();
    await type('Later');
    await press(`${S}draft`);
    expect(calls()[0].body).toEqual({ instagram_account_id: 'a1', kind: 'picture', caption: 'Later', share_to_feed: true, files: [], mode: 'draft' });
  });

  it('a draft keeps a time that has passed, and "Now" takes it away', async () => {
    const draft = post({ status: 'draft', scheduledAt: '2026-12-30T04:30:00.000Z' });
    await sheet(draft);
    await press(`${S}draft`);
    expect(calls()[0].body).not.toHaveProperty('scheduled_at');
    await choose(`${S}when`, 'now');
    await press(`${S}draft`);
    expect(calls()[1].body).toMatchObject({ mode: 'draft', scheduled_at: null });
  });

  it('does not send what Instagram refuses, and keeps the text', async () => {
    await sheet();
    await type('x'.repeat(2201));
    await press(`${S}draft`);
    expect(problem()).toContain('errors.caption_too_long');
    expect(find((el) => el.props.id === 'id-caption')!.props).toMatchObject({ 'aria-invalid': true, value: 'x'.repeat(2201) });
    expect(h.fetch).not.toHaveBeenCalled();
  });

  it('shows the reason of every refusal and keeps the text', async () => {
    await sheet();
    await type('Hello');
    await add('image/png');
    for (const [code, status] of [['file_unavailable', 409], ['file_shape', 400], ['permission_missing', 409], ['account_not_found', 404], ['workspace_blocked', 402], ['instagram_not_enabled', 503]] as const) {
      h.fetch.mockResolvedValue(answer({ error: code }, status));
      await press(`${S}now`);
      expect(problem()).toContain(`errors.${code}`);
    }
    for (const [status, code] of [[429, 'rate_limited'], [403, 'forbidden'], [500, 'generic']] as const) {
      h.fetch.mockResolvedValue(answer({ error: 'Some sentence.' }, status));
      await press(`${S}now`);
      expect(problem()).toContain(`errors.${code}`);
    }
    expect(find((el) => el.props.id === 'id-caption')!.props.value).toBe('Hello');
    expect(props.onSaved).not.toHaveBeenCalled();
  });

  it('says a new post may be saved when no answer came, and reads the list again', async () => {
    h.fetch.mockRejectedValue(new TypeError('offline'));
    await sheet();
    await add('image/png');
    await press(`${S}now`);
    expect(problem()).toContain('errors.maybe_saved');
    expect(props.onUnclear).toHaveBeenCalledOnce();
  });

  it('a version conflict keeps the text: keep mine sends the new version, load takes the other post', async () => {
    const theirs = post({ version: 7, caption: 'Theirs' });
    await sheet(post());
    await type('Mine');
    h.fetch.mockResolvedValueOnce(answer({ error: 'version_changed', post: theirs }, 409));
    await press(`${S}schedule`);
    expect(calls()[0]).toMatchObject({ url: '/api/instagram/posts/p1', method: 'PATCH', body: { version: 3, caption: 'Mine', mode: 'schedule', scheduled_at: '2027-01-05T04:30:00.000Z' } });
    expect(byTest('post-conflict')).toBeDefined();
    expect(button(`${S}schedule`)!.props.disabled).toBe(true);
    await press(`${S}conflictKeep`);
    await press(`${S}schedule`);
    expect(calls()[1].body).toMatchObject({ version: 7, caption: 'Mine' });

    await sheet(post());
    await type('Mine');
    h.fetch.mockResolvedValueOnce(answer({ error: 'version_changed', post: theirs }, 409));
    await press(`${S}schedule`);
    await press(`${S}conflictLoad`);
    expect(find((el) => el.props.id === 'id-caption')!.props.value).toBe('Theirs');
    (tree.props.onOpenChange as (open: boolean) => void)(false);
    await settle();
    expect(h.confirm).not.toHaveBeenCalled(); // nothing typed since
    expect(props.onClose).toHaveBeenCalledOnce();
  });

  it('a post that is being published cannot be saved any more', async () => {
    const now = post({ status: 'publishing', version: 4 });
    h.fetch.mockResolvedValue(answer({ error: 'not_changeable', post: now }, 409));
    await sheet(post());
    await press(`${S}schedule`);
    expect(texts()).toContain('errors.not_changeable');
    expect(button(`${S}schedule`)!.props.disabled).toBe(true);
    await press(`${S}showPost`);
    expect(props.onShow).toHaveBeenCalledWith(now);
  });

  it('asks before it closes with changes', async () => {
    h.confirm.mockResolvedValue(false);
    await sheet();
    await type('Typed');
    (tree.props.onOpenChange as (open: boolean) => void)(false);
    await settle();
    expect(props.onClose).not.toHaveBeenCalled();
    h.confirm.mockResolvedValue(true);
    (tree.props.onOpenChange as (open: boolean) => void)(false);
    await settle();
    expect(props.onClose).toHaveBeenCalledOnce();
  });

  it('shows the progress of an upload, waits for it, and stops it', async () => {
    let signal: AbortSignal | undefined;
    h.upload.mockImplementation((_path: string, _file: File, options: { signal: AbortSignal; onProgress: (share: number) => void }) => {
      signal = options.signal;
      options.onProgress(0.4);
      return new Promise(() => {});
    });
    await sheet();
    field().onAdd([new File(['x'], 'a.png', { type: 'image/png' })]);
    await settle();
    expect(field().files[0]).toMatchObject({ id: null, progress: 0.4 });
    expect(button(`${S}now`)!.props.disabled).toBe(true);
    field().onRemove(field().files[0].key);
    await settle();
    expect(signal!.aborted).toBe(true);
    expect(field().files).toEqual([]);
    expect(button(`${S}now`)!.props.disabled).toBe(false);
  });

  it('names the file that was refused: before the upload, and by the server', async () => {
    await sheet();
    h.upload.mockResolvedValue({ status: 400, json: { error: 'too_small' } });
    field().onAdd([new File(['x'], 'clip.mp4', { type: 'video/mp4' }), new File(['x'], 'a.png', { type: 'image/png' }), new File(['x'], 'b.png', { type: 'image/png' })]);
    await settle();
    expect(h.upload).toHaveBeenCalledTimes(1);
    expect(field().problems).toEqual([{ name: 'clip.mp4', code: 'file_kind' }, { name: 'b.png', code: 'file_count' }, { name: 'a.png', code: 'too_small' }]);
    expect(field().files).toEqual([]);
  });

  it('copies a file from the library', async () => {
    await sheet();
    h.fetch.mockResolvedValue(answer({ media: { id: 'm9', mediaKind: 'picture', width: 800, height: 800 } }, 201));
    field().onPick({ id: 'lib1', url: '/m/lib1', kind: 'image', filename: 'cup.png', content_type: 'image/png' });
    await settle();
    expect(calls()).toEqual([{ url: '/api/instagram/posts/media', method: 'POST', body: { library_media_id: 'lib1' } }]);
    expect(field().files[0]).toMatchObject({ id: 'm9', width: 800 });
    field().onPick({ id: 'lib2', url: '/m/lib2', kind: 'document', filename: 'a.pdf', content_type: 'application/pdf' });
    await settle();
    expect(field().problems).toEqual([{ name: 'a.pdf', code: 'unsupported_type' }]);
  });

  it('shows the way to Settings for an account that may not publish, and the form for another', async () => {
    h.accounts.accounts = [{ id: 'a2', username: 'studio', label: '@studio', status: 'active', publishAllowed: false }];
    await sheet();
    expect(byTest('reconnect')).toBeDefined();
    expect(find((el) => el.props.href === '/settings?tab=instagram')).toBeDefined();
    expect(of(PostFilesField)).toBeUndefined();
    expect(button(`${S}now`)).toBeUndefined();
    h.accounts.accounts.push({ id: 'a1', username: 'shop', label: '@shop', status: 'active', publishAllowed: true });
    await sheet();
    expect(byTest('reconnect')).toBeUndefined();
    expect(of(PostFilesField)).toBeDefined();
  });

  it('says why there is no form: loading, failed, no account, no access', async () => {
    for (const [change, text] of [[{ state: 'failed', accounts: [] }, 'accountsFailed'], [{ accounts: [] }, 'noAccounts']] as const) {
      const before = h.accounts;
      h.accounts = { ...before, state: 'state' in change ? change.state : before.state, accounts: [] };
      await sheet();
      expect(find((el) => el.props.message === `${S}${text}` || el.props.title === `${S}${text}`), text).toBeDefined();
      expect(button(`${S}now`)).toBeUndefined();
      h.accounts = before;
    }
    h.closed = true;
    await sheet();
    expect(button(`${S}now`)).toBeUndefined();
  });
});

describe('one post', () => {
  const props = { id: 'p1', canEdit: true, publishingEnabled: true, onClose: vi.fn(), onEdit: vi.fn(), onReuse: vi.fn(), onChanged: vi.fn() };
  const details = async (of: Partial<PostView>, over: Partial<typeof props> = {}) => {
    h.fetch.mockResolvedValue(answer({ post: post(of) }));
    await open(() => PostDetails({ ...props, ...over }));
  };
  const unclear = { status: 'needs_look', reasonCode: 'outcome_unknown' } as const;

  it.each([['isPublished', 'published', 0], ['tryAgain', 'try_again', 1], ['drop', 'drop', 1]] as const)('needs a look: %s', async (label, outcome, questions) => {
    await details(unclear);
    expect(byTest('needs-look')).toBeDefined();
    expect(find((el) => el.props.href === 'https://www.instagram.com/shop/')).toBeDefined();
    const click = button(`${D}${label}`)!.props.onClick as () => void;
    click(); click();
    await settle();
    expect(calls()).toEqual([{ url: '/api/instagram/posts/p1/resolve', method: 'POST', body: { outcome } }]);
    expect(h.confirm).toHaveBeenCalledTimes(questions);
    expect(props.onChanged).toHaveBeenCalledOnce();
  });

  it('try again tells the admin when Instagram says it is published, and sends nothing again', async () => {
    await details(unclear);
    h.fetch.mockResolvedValue(answer({ error: 'already_published', post: post({ status: 'published' }) }, 409));
    await press(`${D}tryAgain`);
    expect(h.success).toHaveBeenCalledWith('InstagramPosts.errors.already_published');
    expect(button(`${D}tryAgain`)).toBeUndefined();
  });

  it('gives a post that is not there a new time, after a question where it may be published', async () => {
    await details(unclear);
    const at = async (time: string | null) => {
      (find((el) => el.props['aria-label'] === `${S}when`)!.props.onValueChange as (v: string) => void)('schedule');
      await settle();
      if (time) (find((el) => el.props.label === `${S}time` && typeof el.props.onChange === 'function')!.props.onChange as (v: string) => void)(time);
      await settle();
    };
    await at(null);
    await press(`${D}tryAgain`);
    expect(texts()).toContain('errors.time_missing');
    expect(calls()).toEqual([]);
    await at('2027-01-05T10:00');
    await press(`${D}tryAgain`);
    expect(h.confirm).toHaveBeenCalledOnce();
    expect(calls()).toEqual([{ url: '/api/instagram/posts/p1/resolve', method: 'POST', body: { outcome: 'try_again', scheduled_at: '2027-01-05T04:30:00.000Z' } }]);
    vi.clearAllMocks();
    await details({ status: 'needs_look', reasonCode: 'missed_time' });
    await at('2027-01-05T10:00');
    await press(`${S}schedule`);
    expect(h.confirm).not.toHaveBeenCalled();
    expect(calls()).toHaveLength(1);
  });

  it('stays as it is when Instagram did not answer', async () => {
    await details(unclear);
    h.fetch.mockResolvedValue(answer({ error: 'check_failed' }, 502));
    await press(`${D}tryAgain`);
    expect(texts()).toContain('errors.check_failed');
    expect(button(`${D}tryAgain`)).toBeDefined();
    expect(props.onChanged).not.toHaveBeenCalled();
  });

  it('a post that is known not to be published needs no look at Instagram', async () => {
    for (const reasonCode of ['missed_time', 'limit_reached', 'token_invalid']) {
      await details({ status: 'needs_look', reasonCode });
      expect(byTest('needs-look')).toBeUndefined();
      expect(button(`${D}isPublished`)).toBeUndefined();
      expect(button(`${D}publishNow`)).toBeDefined();
      expect(!!find((el) => el.props.href === '/settings?tab=instagram')).toBe(reasonCode === 'token_invalid');
    }
    expect(maybePublished({ status: 'needs_look', reasonCode: 'something_new' })).toBe(true);
  });

  it('cancels with the version it saw, after a question; a version conflict shows the new post', async () => {
    await details({});
    h.fetch.mockResolvedValue(answer({ error: 'version_changed', post: post({ version: 9 }) }, 409));
    await press(`${D}cancelPost`);
    expect(texts()).toContain('errors.version_changed');
    h.fetch.mockResolvedValue(answer({ post: post({ status: 'cancelled' }) }));
    await press(`${D}cancelPost`);
    expect(calls().map((c) => c.body)).toEqual([{ version: 3, status: 'cancelled' }, { version: 9, status: 'cancelled' }]);
    expect(button(`${D}cancelPost`)).toBeUndefined();
  });

  it('with posting off only cancels, marks and drops', async () => {
    await details({}, { publishingEnabled: false });
    expect(button(`${D}cancelPost`)).toBeDefined();
    expect(button(`${D}edit`)).toBeUndefined();
    await details(unclear, { publishingEnabled: false });
    expect(button(`${D}isPublished`)).toBeDefined();
    expect(button(`${D}tryAgain`)).toBeUndefined();
  });

  it('while Instagram is checked it says so, without a reason or a way to send it again', async () => {
    await details({ status: 'publishing', reasonCode: 'meta_unreachable' });
    expect(texts()).toContain(`${D}onItsWay`);
    expect(all(tree, (el) => typeof el.props.onClick === 'function')).toEqual([]);
  });

  it('members only read, and finished posts have no buttons', async () => {
    for (const [of, over] of [[{}, { canEdit: false }], [unclear, { canEdit: false }], [{ status: 'published' }, {}], [{ status: 'publishing' }, {}], [{ status: 'failed' }, { canEdit: false }], [{ status: 'failed' }, { publishingEnabled: false }]] as const) {
      await details(of, over);
      expect(all(tree, (el) => typeof el.props.onClick === 'function')).toEqual([]);
    }
    await details({ status: 'failed' });
    await press(`${D}reuse`);
    expect(props.onReuse).toHaveBeenCalledWith(expect.objectContaining({ id: 'p1' }));
  });

  it('says when the post is gone or could not be loaded', async () => {
    h.fetch.mockResolvedValue(answer({ error: 'not_found', message: 'x' }, 404));
    await open(() => PostDetails(props));
    expect(find((el) => el.props.title === `${D}notFound`)).toBeDefined();
    h.fetch.mockRejectedValue(new TypeError('offline'));
    await open(() => PostDetails(props));
    expect(find((el) => el.props.message === `${D}loadFailed` && !!el.props.onRetry)).toBeDefined();
  });
});

describe('the list', () => {
  const list = (posts: PostView[], over: Record<string, unknown> = {}) => answer({ posts, total: posts.length, page: 0, pageSize: 25, publishingEnabled: true, ...over });
  const P = 'InstagramPosts.';
  const header = () => find((el) => el.props.title === `${P}title`)!;

  it('shows the posts, filters them by state, and opens one', async () => {
    h.fetch.mockResolvedValue(list([post(), post({ id: 'p2' })]));
    await open(PostsList);
    expect(h.fetch.mock.calls[0][0]).toBe('/api/instagram/posts');
    const rows = all(tree, (el) => el.type === PostRow);
    expect(rows.map((el) => el.props.accountLabel)).toEqual(['@shop', '@shop']);
    (rows[1].props.onOpen as () => void)();
    expect(h.push).toHaveBeenCalledWith('/instagram/posts?post=p2', { scroll: false });
    (find((el) => el.props['aria-label'] === `${P}filter`)!.props.onValueChange as (v: string) => void)('scheduled');
    await settle();
    expect(h.fetch.mock.lastCall![0]).toBe('/api/instagram/posts?status=scheduled%2Cpreparing');
  });

  it('narrows to one of several accounts', async () => {
    h.accounts.accounts.push({ id: 'a2', username: 'studio', label: '@studio', status: 'active' });
    h.fetch.mockResolvedValue(list([]));
    await open(PostsList);
    (find((el) => Array.isArray(el.props.accounts))!.props.onChange as (v: string) => void)('a2');
    await settle();
    expect(h.fetch.mock.lastCall![0]).toBe('/api/instagram/posts?instagram_account_id=a2');
    expect(find((el) => el.props.title === `${P}emptyFiltered`)).toBeDefined();
    await press(`${P}new`);
    expect(of(PostSheet)!.props.start).toEqual({ instagramAccountId: 'a2' });
  });

  it('admins make posts; members read', async () => {
    h.fetch.mockResolvedValue(list([]));
    await open(PostsList);
    expect(find((el) => el.props.title === `${P}empty`)).toBeDefined();
    await press(`${P}new`);
    expect(of(PostSheet)!.props.post).toBeNull();
    h.admin = false;
    await open(PostsList);
    expect(header().props.primaryAction).toBeUndefined();
    expect(texts()).toContain(`${P}readOnly`);
  });

  it('with posting off says so, offers no new post, and still lists the waiting ones', async () => {
    h.fetch.mockResolvedValue(list([post()], { publishingEnabled: false }));
    await open(PostsList);
    expect(byTest('posting-off')).toBeDefined();
    expect(header().props.primaryAction).toBeUndefined();
    expect(all(tree, (el) => el.type === PostRow)).toHaveLength(1);
  });

  it('opens the post of the address, and leaves the address when it closes', async () => {
    h.postParam = 'p7';
    h.fetch.mockResolvedValue(list([]));
    await open(PostsList);
    const shown = of(PostDetails)!;
    expect(shown.props.id).toBe('p7');
    (shown.props.onClose as () => void)();
    expect(h.replace).toHaveBeenCalledWith('/instagram/posts', { scroll: false });
  });

  it('starts a new post with the text of one that failed, without its files', async () => {
    h.postParam = 'p7';
    h.fetch.mockResolvedValue(list([]));
    await open(PostsList);
    (of(PostDetails)!.props.onReuse as (p: PostView) => void)(post({ status: 'failed', kind: 'reel', caption: 'Try me', shareToFeed: false }));
    h.postParam = null;
    await settle();
    const { post: none, start } = of(PostSheet)!.props as { post: null; start: Record<string, unknown> };
    expect([none, start]).toEqual([null, { instagramAccountId: 'a1', kind: 'reel', caption: 'Try me', shareToFeed: false }]);
  });

  it('a failed load can be tried again', async () => {
    h.fetch.mockResolvedValue(answer({ error: 'x y' }, 500));
    await open(PostsList);
    const failed = find((el) => el.props.message === `${P}loadFailed`)!;
    h.fetch.mockResolvedValue(list([post()]));
    (failed.props.onRetry as () => void)();
    await settle();
    expect(all(tree, (el) => el.type === PostRow)).toHaveLength(1);
  });

  it('looks again by itself from the time of a post on; a failure then keeps the rows, but not after another filter', async () => {
    const tick = vi.spyOn(globalThis, 'setInterval').mockReturnValue(0 as never);
    try {
      h.fetch.mockResolvedValue(list([post({ scheduledAt: '2027-01-01T00:10:00.000Z' })]));
      await open(PostsList);
      const again = tick.mock.lastCall![0] as () => void;
      again();
      await settle();
      expect(h.fetch).toHaveBeenCalledTimes(1);
      vi.setSystemTime(new Date('2027-01-01T00:11:00.000Z'));
      h.fetch.mockResolvedValue(answer({}, 500));
      again();
      await settle();
      expect(h.fetch).toHaveBeenCalledTimes(2);
      expect(all(tree, (el) => el.type === PostRow)).toHaveLength(1);
      (find((el) => el.props['aria-label'] === `${P}filter`)!.props.onValueChange as (v: string) => void)('failed');
      await settle();
      expect(find((el) => el.props.message === `${P}loadFailed`)).toBeDefined();
    } finally { tick.mockRestore(); }
  });

  it('a row: the first line, the time in the workspace zone, the reason, a placeholder for a file that is gone, the link', async () => {
    const row = (of: PostView) => open(() => PostRow({ post: of, accountLabel: '@shop', onOpen: () => {} }));
    await row(post({ caption: '\nHello\nsecond', status: 'published', publishedAt: '2027-01-05T04:31:00.000Z', permalink: 'https://www.instagram.com/p/x/', files: [] }));
    expect(texts()).toContain('Hello');
    expect(texts()).not.toContain('second');
    expect(texts()).toContain('at 2027-01-05T04:31:00.000Z Asia/Kolkata');
    expect(of(FileThumb)!.props.src).toBeNull();
    expect(find((el) => el.props.href === 'https://www.instagram.com/p/x/')!.props['aria-label']).toBe(`${P}openOnInstagram:Hello`);
    await open(() => PostReason({ post: { status: 'failed', reasonCode: 'made_up' } }));
    expect(texts()).toBe(`${P}reasons.generic`);
    await open(() => PostReason({ post: { status: 'scheduled', reasonCode: 'limit_reached' } }));
    expect(texts()).toBe(`${P}waiting:${P}reasons.limit_reached`);
    await open(() => PostStateBadge({ post: { status: 'needs_look', scheduledAt: null } }));
    expect(texts()).toBe(`${P}status.needs_look`);
    await open(() => FileThumb({ src: '/x', mediaKind: 'picture' }));
    (find((el) => el.type === 'img')!.props.onError as () => void)();
    draw();
    expect(find((el) => el.type === 'img')).toBeUndefined();
  });
});

describe('the files of a carousel', () => {
  it('can be put in order and removed, and take no more than ten', async () => {
    const file = (key: string) => ({ key, id: key, name: key, mediaKind: 'picture' as const, width: 1, height: 1, altText: '', src: null, progress: null });
    const handlers = { onAdd: vi.fn(), onPick: vi.fn(), onRemove: vi.fn(), onMove: vi.fn(), onAltText: vi.fn() };
    const show = (files: ReturnType<typeof file>[], kind: PostKind = 'carousel') => open(() => PostFilesField({ kind, files, problems: [], ...handlers }));
    const labelled = (label: string) => find((el) => el.props['aria-label'] === `InstagramPosts.files.${label}`)!;
    await show([file('a'), file('b')]);
    (labelled('down:a').props.onClick as () => void)();
    expect(handlers.onMove.mock.calls[0][0].map((f: { key: string }) => f.key)).toEqual(['b', 'a']);
    (labelled('remove:b').props.onClick as () => void)();
    expect(handlers.onRemove).toHaveBeenCalledWith('b');
    expect(byTest('post-file-input').props.multiple).toBe(true);
    await show(Array.from({ length: 10 }, (_, i) => file(`f${i}`)));
    expect(button('InstagramPosts.files.upload')!.props['aria-disabled']).toBe(true);
    await show([file('a')], 'story');
    expect(labelled('altTextFor:a')).toBeUndefined();
  });
});
