// The region format is switched on in an effect of the shell (WorkspaceTimeZoneProvider). Amount fields are filled
// when first drawn, so no page may be part of the shell's first render: it would fill "1234.50" and then refuse it.
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';

vi.mock('next-intl', async (orig) => ({
  ...(await orig<typeof import('next-intl')>()),
  useLocale: () => 'en', useMessages: () => ({}), useTranslations: () => (key: string) => key,
}));
vi.mock('next/navigation', () => ({
  usePathname: () => '/commerce', useRouter: () => ({ push: () => {} }), useSearchParams: () => new URLSearchParams(),
}));

import { DashboardShell } from './dashboard-shell';

it('draws no page before the region format is on', () => {
  const page = vi.fn(() => null);
  const Page = page;
  expect(renderToStaticMarkup(<DashboardShell><Page /></DashboardShell>)).toContain('loading');
  expect(page).not.toHaveBeenCalled();
});
