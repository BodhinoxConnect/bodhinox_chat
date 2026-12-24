// The WhatsApp page keeps the PIN shown once while its body reloads, and AI setup never offers a form it could not load.
// No DOM here: a component is called as a function, its state lives in its own cells by call order, each effect runs once.
import { isValidElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  cells: [] as unknown[],
  next: 0,
  ran: new Set<string>(),
  numbers: [] as Record<string, unknown>[],
  rows: [] as Record<string, unknown>[],
  ai: null as Record<string, unknown> | null,
  draft: null as { dirty: boolean } | null,
  accountId: 'a-1',
}));
vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  const cell = (initial: unknown) => {
    const cells = h.cells, i = h.next++;
    if (!(i in cells)) cells[i] = typeof initial === 'function' ? initial() : initial;
    return [cells, i] as const;
  };
  const useState = (initial: unknown) => {
    const [cells, i] = cell(initial);
    return [cells[i], (value: unknown) => { cells[i] = typeof value === 'function' ? value(cells[i]) : value; }];
  };
  const useRef = (initial: unknown) => { const [cells, i] = cell({ current: initial }); return cells[i]; };
  const useEffect = (run: () => void) => {
    if (h.ran.has(run.toString())) return;
    h.ran.add(run.toString());
    run();
  };
  const useCallback = (fn: unknown) => fn;
  const hooks = { useCallback, useEffect, useRef, useState };
  return { ...actual, default: { ...actual, ...hooks }, ...hooks };
});
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(), useRouter: () => ({}) }));
vi.mock('next-intl', () => ({
  useTranslations: () => Object.assign((key: string) => key, { rich: (key: string) => key, markup: (key: string) => key, has: () => true }),
}));
vi.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => async () => true }));
vi.mock('@/hooks/use-auth', () => ({
  useAuth: () => ({ user: { id: 'u-1' }, accountId: h.accountId, accountRole: 'admin', loading: false, profileLoading: false, canEditSettings: true }),
}));
vi.mock('@/hooks/use-workspace-time', () => ({ useWorkspaceTime: () => ({ formatWith: (iso: string) => iso }) }));
vi.mock('@/lib/data/client', () => {
  const query = { select: () => query, eq: () => query, order: () => query, then: (done: (v: unknown) => void) => done({ data: h.rows, error: null }) };
  return { createClient: () => ({ from: () => query }) };
});
vi.mock('@/lib/account/members', () => ({ fetchAccountMembers: async () => [], memberLabel: () => '' }));
vi.mock('@/lib/auth/client', () => ({
  authFetch: async (url: string) => {
    if (url === '/api/ai/config') return h.ai ? Response.json(h.ai) : Response.json({ error: 'down' }, { status: 500 });
    return Response.json({ connected: true });
  },
}));
vi.mock('./channel-enable-row', () => ({ ChannelEnableRow: () => null, useChannelEnabled: () => true }));
vi.mock('./settings-draft', () => ({ useSettingsDraft: (_section: string, draft: { dirty: boolean }) => { h.draft = draft; }, useUnsavedSections: () => new Set() }));
vi.mock('./numbers/use-whatsapp-numbers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./numbers/use-whatsapp-numbers')>()),
  useWhatsAppNumbers: () => ({ numbers: h.numbers, reload: async () => {}, manualConnect: false }),
}));

import { AiConfig } from './ai-config';
import { NumberSummaryCard } from './numbers/number-summary-card';
import { WhatsAppConfig } from './whatsapp-config';

type Props = Record<string, unknown> & { children?: ReactNode };
type Drawn = { name: string; type: unknown; props: Props };

/** Every element drawn, without calling the components inside it; `action` holds elements too. */
function elements(node: ReactNode, out: Drawn[] = []): Drawn[] {
  if (Array.isArray(node)) node.forEach((child) => elements(child, out));
  else if (isValidElement<Props>(node)) {
    out.push({ name: typeof node.type === 'function' ? node.type.name : String(node.type), type: node.type, props: node.props });
    elements(node.props.action as ReactNode, out);
    elements(node.props.children, out);
  }
  return out;
}
const stores = new Map<unknown, unknown[]>();
function draw(type: unknown, props: Props = {}): Drawn[] {
  if (!stores.has(type)) stores.set(type, []);
  h.cells = stores.get(type)!;
  h.next = 0;
  return elements((type as (p: Props) => ReactNode)(props));
}
const named = (drawn: Drawn[], name: string) => drawn.find((e) => e.name === name);
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

beforeEach(() => {
  stores.clear();
  h.ran.clear();
  h.numbers = [];
  h.rows = [];
  h.ai = null;
  h.draft = null;
  h.accountId = 'a-1';
  vi.stubGlobal('document', { querySelector: () => null, getElementById: () => null });
  vi.stubGlobal('window', { addEventListener: () => {}, removeEventListener: () => {}, location: { search: '' } });
});

describe('the two-step PIN shown once after Connect with Facebook', () => {
  const NEW = { id: 'n-new', phone_number_id: '222', display_name: 'New', status: 'connected' };
  const OLD = { id: 'n-old', phone_number_id: '111', display_name: 'Old', status: 'connected' };
  const page = () => draw(WhatsAppConfig);
  const body = () => { const found = named(page(), 'WhatsAppConfigBody')!; return draw(found.type, found.props); };
  const shownPin = () => named(page(), 'SignupPinDialog')!.props.pin;

  it.each([['a first number', []], ['an extra number', [OLD]]])('stays until it is closed: %s', async (_name, before) => {
    h.numbers = before;
    h.rows = before;
    body();
    await settle();
    const tabsBefore = named(body(), 'Tabs') !== undefined;
    expect(tabsBefore).toBe(before.length > 0);
    const chooser = named(body(), 'WhatsAppConnectChooser')!;

    (chooser.props.onPin as (pin: string) => void)('123456');
    h.numbers = [...before, NEW];
    h.rows = [...before, NEW];
    const connected = (chooser.props.onConnected as (n: unknown) => Promise<void>)(NEW);
    await Promise.resolve();
    await Promise.resolve();
    // The body is only its loading rows now: the button, wherever it was, is gone.
    expect(named(body(), 'WhatsAppConnectChooser')).toBeUndefined();
    expect(shownPin()).toBe('123456');

    await connected;
    expect(named(body(), 'Tabs')).toBeDefined();
    expect(shownPin()).toBe('123456');

    (named(page(), 'SignupPinDialog')!.props.onClose as () => void)();
    expect(shownPin()).toBeNull();
  });

  it('also reaches the page from Reconnect in the numbers list', async () => {
    h.numbers = [OLD];
    h.rows = [OLD];
    body();
    await settle();
    (named(body(), 'NumbersList')!.props.onPin as (pin: string) => void)('654321');
    expect(shownPin()).toBe('654321');
  });

  it('is hidden while another tab has this page on another workspace, and back with its own', () => {
    (named(page(), 'WhatsAppConfigBody')!.props.onPin as (pin: string) => void)('123456');
    h.accountId = 'a-2';
    expect(shownPin()).toBeNull();
    h.accountId = 'a-1';
    expect(shownPin()).toBe('123456');
  });
});

describe('AI setup', () => {
  const page = async () => { draw(AiConfig); await settle(); draw(AiConfig); return draw(AiConfig); };
  const saveButton = (drawn: Drawn[]) => drawn.find((e) => typeof e.props.onClick === 'function' && [e.props.children].flat(3).includes('save'));
  const SAVED = { configured: true, key_mode: 'own', has_key: true, provider: 'openai', model: 'gpt-4o-mini', system_prompt: 'Real', is_active: true, auto_reply_enabled: true };

  it('shows Retry and no form when the saved setup cannot be loaded', async () => {
    const failed = await page();
    const error = named(failed, 'InlineError')!;
    expect(error).toBeDefined();
    expect(saveButton(failed)).toBeUndefined();
    expect(h.draft!.dirty).toBe(false);

    h.ai = SAVED;
    (error.props.onRetry as () => void)();
    await settle();
    expect(named(await page(), 'InlineError')).toBeUndefined();
  });

  it('can save the offered Bodhinox AI when the own key is no longer stored', async () => {
    h.ai = { ...SAVED, has_key: false };
    expect(saveButton(await page())).toBeDefined();
  });

  it('leaves a complete saved setup to the Save bar', async () => {
    h.ai = SAVED;
    expect(saveButton(await page())).toBeUndefined();
    expect(h.draft!.dirty).toBe(false);
  });
});

describe('Verify with Meta', () => {
  it.each([true, false])('is offered when registered is %s', (registered) => {
    const number = { id: 'n-1', phone_number_id: '111', display_name: 'Shop', name_status: 'APPROVED' } as never;
    const card = draw(NumberSummaryCard, { number, registered, verifying: false, onVerify: () => {} });
    expect(card.some((e) => [e.props.children].flat(3).includes('verify'))).toBe(true);
    expect(renderToStaticMarkup(<>{card.map((e) => (e.name === 'span' ? e.props.children : null))}</>).includes('notRegistered')).toBe(!registered);
  });
});
