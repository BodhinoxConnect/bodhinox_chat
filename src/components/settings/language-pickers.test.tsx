// The two language menus (Your profile, Workspace) offer what the API says this deployment offers.
// Static rendering never runs effects, so an effect runs once during render here, with calls that answer at once.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  ran: new Set<string>(), now: { then: () => undefined } as unknown,
}));
vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  const useEffect = (run: () => void) => {
    const key = run.toString();
    if (!key.includes('syncLocale') && !key.includes('/api/account/workspace')) return;
    if (h.ran.has(key)) return;
    h.ran.add(key);
    run();
  };
  return { ...actual, default: { ...actual, useEffect }, useEffect };
});
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('next-intl', () => ({ useLocale: () => 'en', useTranslations: () => (key: string) => key }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ user: { id: 'u' }, profile: { full_name: 'A', email: 'a@example.test' }, refreshProfile: vi.fn() }) }));
vi.mock('@/hooks/use-workspace-time', () => ({ useWorkspaceTime: () => ({ formatWith: () => '', timeZone: 'UTC', format: () => '' }) }));
vi.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => vi.fn() }));
// Cards of their own under the form, tested apart.
vi.mock('./add-workspace-card', () => ({ AddWorkspaceCard: () => null }));
vi.mock('./email-test-card', () => ({ EmailTestCard: () => null }));
vi.mock('./deals-settings', () => ({ CurrencyRow: () => null }));
vi.mock('./privacy/delete-workspace-card', () => ({ DeleteWorkspaceRow: () => null }));
vi.mock('./privacy/account-cards', () => ({ LeaveWorkspaceRow: () => null }));
vi.mock('@/lib/data/client', () => ({ createClient: () => ({}) }));
vi.mock('@/lib/auth/client', () => ({ authFetch: () => ({ then: () => undefined }) }));
vi.mock('@/lib/i18n/locale-client', () => ({ syncLocale: () => h.now, saveLocale: vi.fn(), saveRegion: vi.fn() }));
vi.mock('./settings-draft', () => ({ useSettingsDraft: vi.fn(), useUnsavedSections: () => new Set(), useReloadWhenSaved: () => vi.fn() }));
vi.mock('@/components/ui/select', () => ({
  Select: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SelectTrigger: ({ id }: { id?: string }) => <i id={id} />,
  SelectValue: () => null,
  SelectContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  SelectItem: ({ value }: { value: string }) => <option value={value} />,
}));

import { ProfileForm } from './profile-form';
import { WorkspaceSection } from './workspace-section';

const answer = (value: unknown) => ({ then: (fn: (value: unknown) => void) => { fn(value); return { catch: () => undefined }; } });
const options = (html: string) => [...html.matchAll(/<option value="([^"]+)"/g)].map((m) => m[1]).filter((code) => /^[a-z]{2}$/.test(code));

beforeEach(() => { h.ran.clear(); vi.restoreAllMocks(); });

const CORE = ['en', 'es', 'ko', 'pt'];
it.each([[CORE], [[...CORE, 'hi']]])('lists %j in Your profile', (available) => {
  h.now = answer({ language: null, workspace_language: null, effective: 'en', changed: false, available });
  expect(options(renderToStaticMarkup(<ProfileForm />))).toEqual(available);
});

it('keeps the four when the server does not send a list (an older release mid-deploy)', () => {
  h.now = answer({ language: 'es', workspace_language: null, effective: 'es', changed: false });
  expect(options(renderToStaticMarkup(<ProfileForm />))).toEqual(CORE);
});

it.each([[CORE], [[...CORE, 'hi']]])('lists %j in Workspace', (languages) => {
  vi.spyOn(Promise, 'all').mockReturnValue(answer([
    { workspace: { name: 'A', default_language: null, slug: 'a' }, can_edit: true, languages },
    { settings: { timezone: 'UTC', working_hours: {} } },
  ]) as never);
  expect(options(renderToStaticMarkup(<WorkspaceSection />))).toEqual(languages);
});
