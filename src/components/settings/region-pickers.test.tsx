// The Number and date format menus (Workspace, Your profile): hidden while the API offers no regions, saved when chosen.
// No DOM here: state lives in `h.cells` by call order and each effect runs once, so a render after a choice shows it.
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  locale: {} as Record<string, unknown>,
  workspace: {} as Record<string, unknown>,
  regions: [] as string[],
  puts: [] as unknown[],
  save: null as null | (() => Promise<boolean>),
  reload: vi.fn(),
  saveRegion: vi.fn(),
  toastError: vi.fn(),
  readName: vi.fn(),
  db: {} as object,
  cells: [] as unknown[],
  next: 0,
  ran: new Set<string>(),
  choose: {} as Record<string, (value: string) => void>,
}));
vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  const useState = (initial: unknown) => {
    const i = h.next++;
    if (!(i in h.cells)) h.cells[i] = typeof initial === 'function' ? initial() : initial;
    return [h.cells[i], (value: unknown) => { h.cells[i] = typeof value === 'function' ? value(h.cells[i]) : value; }];
  };
  const useEffect = (run: () => void) => {
    if (h.ran.has(run.toString())) return;
    h.ran.add(run.toString());
    run();
  };
  return { ...actual, default: { ...actual, useEffect, useState }, useEffect, useState };
});
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: h.toastError } }));
const router = { refresh: vi.fn() };
vi.mock('next/navigation', () => ({ useRouter: () => router }));
vi.mock('next-intl', () => {
  const t = (key: string, values?: Record<string, unknown>) => (values ? `${key}:${Object.values(values).join()}` : key);
  return { useLocale: () => 'en', useTranslations: () => t };
});
const auth = { user: { id: 'u' }, profile: { full_name: 'A', email: 'a@example.test' }, refreshProfile: vi.fn() };
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => auth }));
const time = { formatWith: () => '', timeZone: 'UTC', format: () => '', setTimeZone: () => undefined };
vi.mock('@/hooks/use-workspace-time', () => ({ useWorkspaceTime: () => time }));
vi.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => vi.fn() }));
// Cards of their own under the form, tested apart.
vi.mock('./add-workspace-card', () => ({ AddWorkspaceCard: () => null }));
vi.mock('./email-test-card', () => ({ EmailTestCard: () => null }));
vi.mock('./customer-name-group', () => ({ CustomerNameGroup: () => null }));
vi.mock('@/hooks/use-can', () => ({ useCan: () => true }));
vi.mock('@/hooks/use-customer-name', () => ({ useCustomerName: () => ({ reload: h.readName }) }));
vi.mock('./deals-settings', () => ({ CurrencyRow: () => null }));
vi.mock('./privacy/delete-workspace-card', () => ({ DeleteWorkspaceRow: () => null }));
vi.mock('./privacy/account-cards', () => ({ LeaveWorkspaceRow: () => null }));
vi.mock('@/lib/data/client', () => ({ createClient: () => h.db }));
vi.mock('@/lib/auth/client', () => ({
  authFetch: async (url: string, init?: { method?: string; body?: string }) => {
    if (init?.method === 'PUT') {
      const body = JSON.parse(init.body!);
      h.puts.push([url, body]);
      Object.assign(h.workspace, body);
    }
    return Response.json(url.includes('inbox')
      ? { settings: { timezone: 'UTC', working_hours: {} } }
      : { workspace: h.workspace, can_edit: true, languages: ['en', 'es'], regions: h.regions });
  },
}));
vi.mock('@/lib/i18n/locale-client', () => ({
  syncLocale: async () => h.locale, saveLocale: vi.fn(), saveRegion: h.saveRegion,
}));
vi.mock('./settings-draft', () => ({
  useUnsavedSections: () => new Set(),
  useSettingsDraft: (_section: string, draft: { save: () => Promise<boolean> }) => { h.save = draft.save; },
  useReloadWhenSaved: () => h.reload,
}));
vi.mock('@/components/ui/select', async () => {
  const { createContext, useContext } = await import('react');
  const PickerContext = createContext<null | ((value: string) => void)>(null);
  return {
  Select: ({ children, value, onValueChange }: { children: ReactNode; value: string; onValueChange: (value: string) => void }) => (
    <PickerContext.Provider value={onValueChange}><b data-value={value}>{children}</b></PickerContext.Provider>
  ),
  SelectTrigger: ({ id }: { id?: string }) => { const pick = useContext(PickerContext); if (id) h.choose[id] = pick!; return <i id={id} />; },
  SelectValue: () => null,
  SelectContent: ({ children }: { children: ReactNode }) => <>{children}</>,
  SelectItem: ({ value, children }: { value: string; children: ReactNode }) => <option value={value}>{children}</option>,
  };
});

import { ProfileForm } from './profile-form';
import { WorkspaceSection } from './workspace-section';

const draw = (node: ReactNode) => { h.next = 0; return renderToStaticMarkup(<>{node}</>); };
/** The screen after its data arrived. */
async function show(node: ReactNode) {
  h.cells = [];
  h.ran.clear();
  h.choose = {};
  draw(node);
  await new Promise((resolve) => setTimeout(resolve, 0));
  return draw(node);
}
function choose(node: ReactNode, id: string, value: string) {
  h.choose[id](value);
  return draw(node);
}

beforeEach(() => {
  vi.clearAllMocks();
  h.puts = [];
  h.regions = ['en-IN', 'de-DE'];
  h.workspace = { name: 'Acme', default_language: null, region_format: null, slug: 'acme' };
  h.locale = {
    language: null, workspace_language: null, effective: 'en', changed: false, available: ['en', 'es'],
    region_format: null, workspace_region_format: 'de-DE', effective_region: 'de-DE', region_changed: false, regions: ['en-IN', 'de-DE'],
  };
});

it('hides both menus while the API offers no regions', async () => {
  h.regions = [];
  h.locale = { ...h.locale, regions: [], workspace_region_format: null };
  const workspace = await show(<WorkspaceSection />);
  expect(workspace).toContain('id="workspace-language"');
  expect(workspace).not.toContain('id="workspace-region"');
  const profile = await show(<ProfileForm />);
  expect(profile).toContain('id="profile-language"');
  expect(profile).not.toContain('id="profile-region"');
});

it('Workspace: shows names and an example, and saves only the region beside the name', async () => {
  expect(await show(<WorkspaceSection />)).toContain('India (English)');
  h.locale = { ...h.locale, region_changed: true };
  expect(choose(<WorkspaceSection />, 'workspace-region', 'en-IN')).toContain('12,34,567.89');
  expect(await h.save!()).toBe(true);
  expect(h.puts).toEqual([['/api/account/workspace', { name: 'Acme', region_format: 'en-IN' }]]);
  expect(h.reload).toHaveBeenCalledTimes(1);
});

it('Your profile: offers the workspace format first and saves the member’s own', async () => {
  h.saveRegion.mockResolvedValue({ ...h.locale, region_format: 'en-IN', effective_region: 'en-IN', region_changed: true });
  expect(await show(<ProfileForm />)).toContain('regionFormatWorkspace:Germany (German)');
  choose(<ProfileForm />, 'profile-region', 'en-IN');
  expect(await h.save!()).toBe(true);
  expect(h.saveRegion).toHaveBeenCalledWith('en-IN');
  expect(h.reload).toHaveBeenCalledTimes(1);
});

it('Your profile: a failed save says so and keeps the page', async () => {
  h.saveRegion.mockRejectedValue(new Error('offline'));
  await show(<ProfileForm />);
  choose(<ProfileForm />, 'profile-region', 'en-IN');
  expect(await h.save!()).toBe(false);
  expect(h.toastError).toHaveBeenCalledWith('regionFormatFailed');
  expect(h.reload).not.toHaveBeenCalled();
});

it('Your profile: after the name was saved, the name customers see is read again (A03, 235)', async () => {
  h.db = { auth: { updateUser: async () => ({}) }, from: () => ({ update: () => ({ eq: async () => ({ error: null }) }) }) };
  auth.refreshProfile.mockImplementation(async () => { expect(h.readName).not.toHaveBeenCalled(); });
  await show(<ProfileForm />);
  h.cells[h.cells.indexOf('A')] = 'Ravi';
  draw(<ProfileForm />);
  expect(await h.save!()).toBe(true);
  expect(auth.refreshProfile).toHaveBeenCalledTimes(1);
  expect(h.readName).toHaveBeenCalledTimes(1);
});
