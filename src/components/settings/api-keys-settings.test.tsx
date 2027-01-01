// v3.2-c on the API keys screen: expiry and Renew exist only when the server says they are on.
// No DOM here: a component is called as a function, its state lives in its own cells by call order, each effect runs once.
import { isValidElement, type ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  cells: [] as unknown[],
  next: 0,
  ran: new Set<string>(),
  list: {} as Record<string, unknown>,
  sent: [] as { url: string; method?: string; body: unknown }[],
}));
vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  const useState = (initial: unknown) => {
    const cells = h.cells, i = h.next++;
    if (!(i in cells)) cells[i] = typeof initial === 'function' ? initial() : initial;
    return [cells[i], (value: unknown) => { cells[i] = typeof value === 'function' ? value(cells[i]) : value; }];
  };
  const useEffect = (run: () => void) => {
    if (h.ran.has(run.toString())) return;
    h.ran.add(run.toString());
    run();
  };
  const useCallback = (fn: unknown) => fn;
  return { ...actual, default: { ...actual, useCallback, useEffect, useState }, useCallback, useEffect, useState };
});
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('next-intl', () => ({
  useTranslations: () => Object.assign((key: string, values?: Record<string, unknown>) => `${key}${values ? `:${Object.values(values).join()}` : ''}`, { rich: (key: string) => key, markup: (key: string) => key }),
}));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ canEditSettings: true }) }));
vi.mock('@/hooks/use-workspace-time', () => ({ useWorkspaceTime: () => ({ formatWith: (iso: string) => iso }) }));
vi.mock('@/lib/auth/client', () => ({
  authFetch: async (url: string, init?: { method?: string; body?: string }) => {
    if (!init?.method) return Response.json(h.list);
    h.sent.push({ url, method: init.method, body: init.body && JSON.parse(init.body) });
    return Response.json({ plaintext: 'wacrm_live_new' });
  },
}));

import { ApiKeysSettings } from './api-keys-settings';

type Props = Record<string, unknown> & { children?: ReactNode };
type Drawn = { name: string; type: unknown; props: Props };
const HOUR = 3_600_000;
const at = (ms: number) => new Date(Date.now() + ms).toISOString();
const key = (over: Record<string, unknown> = {}) => ({
  id: 'k-1', name: 'Zapier', key_prefix: 'wacrm_live_ab', scopes: ['contacts:read'], last_used_at: null, expires_at: null,
  revoked_at: null, created_at: at(-HOUR), ...over });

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
/** The entries a row's more menu offers. */
type MenuAction = { label: string; hidden?: boolean; onSelect: () => void };
const menuActions = (drawn: Drawn[]) => drawn.flatMap((e) => (e.props.actions as MenuAction[] | undefined) ?? []).filter((action) => !action.hidden);
const text = (drawn: Drawn[]) => [...drawn.flatMap((e) => [e.props.children].flat(3)).filter((c) => typeof c === 'string'), ...menuActions(drawn).map((action) => action.label)].join('|');
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

const stores = new Map<unknown, unknown[]>();
function draw(type: unknown, props: Props = {}): Drawn[] {
  if (!stores.has(type)) stores.set(type, []);
  h.cells = stores.get(type)!;
  h.next = 0;
  return elements((type as (p: Props) => ReactNode)(props));
}
const page = () => draw(ApiKeysSettings);
/** The named sheet, drawn with the props the page gives it now. */
const sheet = (name: string) => {
  const found = page().find((e) => e.name === name);
  return found ? draw(found.type, found.props) : null;
};
const press = async (drawn: Drawn[], label: string) => {
  const button = drawn.find((e) => typeof e.props.onClick === 'function' && [e.props.children].flat(3).includes(label));
  const run = (button?.props.onClick as (() => void) | undefined) ?? menuActions(drawn).find((action) => action.label === label)?.onSelect;
  expect(run, label).toBeDefined();
  run!();
  await settle();
};
const load = async (list: Record<string, unknown>) => { h.list = list; page(); await settle(); };

beforeEach(() => { stores.clear(); h.ran.clear(); h.sent = []; });

describe('API keys screen', () => {
  // Near its expiry with an old secret still working: everything new would show if it could.
  const oldEnd = at(3 * HOUR);
  const busy = key({ expires_at: at(48 * HOUR), previous_key_expires_at: oldEnd });

  it('shows nothing new unless the server says expiry is on', async () => {
    await load({ keys: [busy] });
    const out = text(page());
    expect(out).toContain('Zapier');
    expect(out).toContain('revoke');
    expect(out).not.toMatch(/\brenew\b|expiresSoon|oldSecretUntil/);
    expect(sheet('RenewKeyDialog')).toBeNull();
    expect(sheet('CreateKeyDialog')!.map((e) => e.name)).not.toContain('ExpirySelect');
  });

  it('with expiry on: the badge, the old secret, Renew and the expiry choice for a new key', async () => {
    await load({ keys: [busy], api_key_expiry_enabled: true });
    const out = text(page());
    expect(out).toContain('expiresSoon');
    expect(out).toContain(`oldSecretUntil:${oldEnd}`);
    expect(out).toContain('renew');
    expect(sheet('CreateKeyDialog')!.map((e) => e.name)).toContain('ExpirySelect');
  });

  it('access levels: the level of a key is always shown, the choice only when the server says so, and the chosen level is sent (backlog 290)', async () => {
    await load({ keys: [key({ access_level: 'prepare' })] });
    expect(text(page())).toContain('levelPrepare');
    expect(sheet('CreateKeyDialog')!.map((e) => e.name)).not.toContain('LevelSelect');
    stores.clear(); h.ran.clear();
    await load({ keys: [key({ access_level: 'prepare' }), key({ id: 'k-2' })], api_key_levels_enabled: true });
    expect(text(page()).match(/levelPrepare/g)).toHaveLength(1);
    const form = sheet('CreateKeyDialog')!;
    (form.find((e) => e.name === 'LevelSelect')!.props.onChange as (level: string) => void)('send');
    (form.find((e) => e.props.id === 'api-key-name')!.props.onChange as (event: unknown) => void)({ target: { value: 'Claude' } });
    await press(sheet('CreateKeyDialog')!, 'createKey');
    expect(h.sent).toEqual([{ url: '/api/account/api-keys', method: 'POST', body: { name: 'Claude', scopes: [], accessLevel: 'send' } }]);
  });

  it('offers the scopes the server names, and today\'s list when it names none (v3.2-e)', async () => {
    const offered = () => sheet('CreateKeyDialog')!.filter((e) => e.name === 'label').map((e) => text(elements(e.props.children))).join(' ');
    await load({ keys: [] });
    expect(offered()).toContain('contacts:read');
    expect(offered()).not.toMatch(/lists:|media:|health:|charges:|usage:|deals:/);
    stores.clear(); h.ran.clear();
    await load({ keys: [], offered_scopes: ['contacts:read', 'lists:write', 'media:read', 'newer:scope'] });
    expect(offered()).toContain('lists:write|Add and remove list members');
    expect(offered()).toContain('media:read|Download the files of messages');
    expect(offered()).not.toMatch(/messages:send|newer:scope/);
  });

  it('a revoked or expired key has no Renew', async () => {
    await load({ keys: [key({ revoked_at: at(-HOUR) }), key({ id: 'k-2', expires_at: at(-HOUR) })], api_key_expiry_enabled: true });
    expect(text(page())).not.toMatch(/\brenew\b|expiresSoon/);
  });

  it('Renew posts the chosen days and shows the new secret once', async () => {
    await load({ keys: [key()], api_key_expiry_enabled: true });
    await press(page(), 'renew');
    const form = sheet('RenewKeyDialog')!;
    expect(text(form)).toContain('renewDesc');
    const select = form.find((e) => e.name === 'ExpirySelect')!;
    expect(select.props.value).toBeNull();
    (select.props.onChange as (days: number) => void)(30);
    await press(sheet('RenewKeyDialog')!, 'renew');
    expect(h.sent).toEqual([{ url: '/api/account/api-keys/k-1/renew', method: 'POST', body: { expiresInDays: 30 } }]);

    const shown = sheet('RenewKeyDialog')!.find((e) => e.name === 'OneTimeSecret')!;
    expect(shown.props.secret).toBe('wacrm_live_new');
    (shown.props.onDone as () => void)();
    expect(sheet('RenewKeyDialog')!.map((e) => e.name)).not.toContain('OneTimeSecret');
  });

  it('says the old secret ends with the key when that is sooner than 24 hours', async () => {
    const soon = key({ expires_at: at(2 * HOUR) });
    await load({ keys: [soon], api_key_expiry_enabled: true });
    await press(page(), 'renew');
    expect(text(sheet('RenewKeyDialog')!)).toContain(`renewDescExpiring:${soon.expires_at}`);
  });
});
