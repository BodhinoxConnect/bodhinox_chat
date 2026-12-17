// The public status page and its footer link (v1.4-n): nothing at all while off, a redirect to an outside page, staff text
// escaped, and an honest message when the status cannot be read.
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import en from '../../../../messages/en.json';

const h = vi.hoisted(() => ({ status: vi.fn(), hint: vi.fn() }));
vi.mock('next/navigation', () => ({ notFound: () => { throw new Error('NOT_FOUND'); }, redirect: (to: string) => { throw new Error(`REDIRECT:${to}`); } }));
vi.mock('next-intl/server', async () => {
  const { createFormatter, createTranslator } = await import('next-intl');
  return {
    getTranslations: async (namespace: string) => createTranslator({ locale: 'en', messages: en, namespace: namespace as never }),
    getFormatter: async () => createFormatter({ locale: 'en' }),
  };
});
vi.mock('@/lib/status/public', () => ({ loadPublicStatus: h.status, healthHint: h.hint }));
vi.mock('@/components/status/subscribe-form', () => ({ StatusSubscribeForm: () => <form data-testid="subscribe" /> }));
vi.mock('@/components/status/status-token-form', () => ({ StatusTokenForm: () => <form /> }));

import { MarketingShell } from '../shell';
import StatusPage, { generateMetadata } from './page';
import ConfirmPage from './confirm/page';
import UnsubscribePage from './unsubscribe/page';

/** Resolves async server components, which renderToStaticMarkup does not await. */
async function html(node: React.ReactNode): Promise<string> {
  const { renderToReadableStream } = await import('react-dom/server.edge' as string) as typeof import('react-dom/server');
  return new Response(await renderToReadableStream(node)).text();
}
const incident = { id: 'i', title: '<b>Slow</b> sends', components: ['whatsapp'], impact: 'degraded', worstImpact: 'degraded', phase: 'investigating',
  startedAt: '2027-03-10T10:00:00Z', resolvedAt: null, updates: [{ id: 'u', phase: 'investigating', impact: 'degraded', components: ['whatsapp'], body: '<script>x</script>', createdAt: '2027-03-10T10:05:00Z' }] };
const query = { searchParams: Promise.resolve({ t: 'x' }) };

beforeEach(() => {
  vi.stubEnv('APP_URL', 'https://app.example.test'); vi.stubEnv('STATUS_PAGE_ENABLED', 'true');
  vi.stubEnv('SMTP_URL', ''); h.hint.mockResolvedValue(false);
});
afterEach(() => vi.unstubAllEnvs());

describe('/status', () => {
  it('does not exist while the switch is off, and gives no title away', async () => {
    vi.stubEnv('STATUS_PAGE_ENABLED', '');
    for (const page of [StatusPage(), ConfirmPage(query), UnsubscribePage(query)]) await expect(page).rejects.toThrow('NOT_FOUND');
    expect(await generateMetadata()).toEqual({});
    expect(h.status).not.toHaveBeenCalled();
  });
  it('redirects to an outside page', async () => {
    vi.stubEnv('STATUS_PAGE_URL', 'https://status.example.test/x');
    await expect(StatusPage()).rejects.toThrow('REDIRECT:https://status.example.test/x');
    await expect(ConfirmPage(query)).rejects.toThrow('NOT_FOUND');
  });
  it('shows an open incident as text, in UTC, and hides the hint then', async () => {
    h.status.mockResolvedValue({ unavailable: false, stale: false, incidents: [incident] });
    h.hint.mockResolvedValue(true);
    const page = await html(await StatusPage());
    expect(page).toContain('&lt;b&gt;Slow&lt;/b&gt; sends');
    expect(page).toContain('&lt;script&gt;x&lt;/script&gt;');
    expect(page).not.toContain('<script>x');
    expect(page).toContain('UTC');
    expect(page).not.toContain(en.StatusPage.hint);
    expect(page).not.toContain('data-testid="subscribe"');
  });
  it('shows the hint without an incident, the form with SMTP, and says so when the status cannot be read', async () => {
    vi.stubEnv('SMTP_URL', 'smtp://x'); vi.stubEnv('AUTH_EMAIL_FROM', 'a@example.test');
    h.status.mockResolvedValue({ unavailable: false, stale: true, incidents: [] });
    h.hint.mockResolvedValue(true);
    const page = await html(await StatusPage());
    for (const text of [en.StatusPage.hint, en.StatusPage.stale, en.StatusPage.overall.operational, 'data-testid="subscribe"']) expect(page).toContain(text);
    h.status.mockResolvedValue({ unavailable: true });
    const down = await html(await StatusPage());
    expect(down).toContain(en.StatusPage.unavailable);
    expect(down).not.toContain(en.StatusPage.overall.operational);
  });
});

describe('the footer link', () => {
  const footer = async () => renderToStaticMarkup(await MarketingShell({ children: null })).split('<footer')[1];
  it('is absent while off, /status in the app, and the outside address otherwise', async () => {
    vi.stubEnv('STATUS_PAGE_ENABLED', '');
    expect(await footer()).not.toMatch(/status/i);
    vi.stubEnv('STATUS_PAGE_ENABLED', 'true');
    expect(await footer()).toContain('href="/status"');
    vi.stubEnv('STATUS_PAGE_URL', 'https://status.example.test');
    expect(await footer()).toContain('href="https://status.example.test/"');
  });
});
