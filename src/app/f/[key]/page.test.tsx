// /f/<key>: what is refused before the database is touched, and the notice a limited visitor sees.
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ limit: vi.fn(), resolve: vi.fn(), headers: {} as Record<string, string> }));
vi.mock('next/navigation', () => ({ notFound: () => { throw new Error('NOT_FOUND'); } }));
vi.mock('next/headers', () => ({ headers: async () => ({ get: (name: string) => h.headers[name] ?? null }) }));
vi.mock('next-intl/server', () => ({ getTranslations: async (scope: string) => (key: string) => `${scope}.${key}` }));
vi.mock('@/components/web-forms/public-web-form', () => ({ PublicWebForm: ({ formKey }: { formKey: string }) => <div>form {formKey}</div> }));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: h.limit }));
vi.mock('@/lib/web-forms/drafts', () => ({ resolveLiveForm: h.resolve }));

import WebFormPage from './page';

const KEY = 'abcdefghijkl';
const NOTICE = 'WebForms.public.errors.too_many_requests';
const render = async (key = KEY) => renderToStaticMarkup(await WebFormPage({ params: Promise.resolve({ key }) }));
const refuse = (prefix: string) => h.limit.mockImplementation(async (key: string) => ({ success: !key.startsWith(prefix) }));

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('WEB_FORMS_ENABLED', 'true');
  vi.stubEnv('RATE_LIMIT_REAL_IP_ENABLED', 'true');
  h.headers = { 'x-real-ip': '203.0.113.9', 'x-forwarded-for': '203.0.113.9, 198.51.100.1' };
  h.limit.mockResolvedValue({ success: true });
  h.resolve.mockResolvedValue({ accountId: 'a', formId: 'f' });
});
afterEach(() => vi.unstubAllEnvs());

describe('/f/<key>', () => {
  it('is not found with the switch off or for a malformed key, with no counter and no lookup', async () => {
    await expect(render('NOT-A-KEY')).rejects.toThrow('NOT_FOUND');
    vi.stubEnv('WEB_FORMS_ENABLED', '');
    await expect(render()).rejects.toThrow('NOT_FOUND');
    expect(h.limit).not.toHaveBeenCalled();
    expect(h.resolve).not.toHaveBeenCalled();
  });

  it('renders a live form, counting the address and then the form', async () => {
    expect(await render()).toContain(`form ${KEY}`);
    expect(h.limit.mock.calls.map(([key, options]) => [key, options.limit])).toEqual([['webforms:view:203.0.113.9', 60], ['webforms:form:read:f', 1200]]);
  });

  it('counts the form only while the address is a shared edge', async () => {
    vi.stubEnv('RATE_LIMIT_REAL_IP_ENABLED', '');
    refuse('webforms:view:');
    expect(await render()).toContain(`form ${KEY}`);
    expect(h.limit.mock.calls.map(([key]) => key)).toEqual(['webforms:form:read:f']);
  });

  it('shows the notice over the per-address limit without a lookup', async () => {
    refuse('webforms:view:');
    expect(await render()).toContain(NOTICE);
    expect(h.resolve).not.toHaveBeenCalled();
  });

  it('shows the notice over the per-form limit', async () => {
    refuse('webforms:form:');
    const html = await render();
    expect(html).toContain(NOTICE);
    expect(html).not.toContain(`form ${KEY}`);
  });

  it('is not found for an unknown key, with no form counter', async () => {
    h.resolve.mockResolvedValue(null);
    await expect(render()).rejects.toThrow('NOT_FOUND');
    expect(h.limit).toHaveBeenCalledTimes(1);
  });
});
