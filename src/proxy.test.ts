import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { readdirSync } from 'node:fs';
const mocks = vi.hoisted(() => ({
  resolve: vi.fn(),
  enrollment: vi.fn(),
  mutation: vi.fn(),
  gate: vi.fn(),
}));
vi.mock('@/lib/auth/session', () => ({
  resolveSession: mocks.resolve,
  resolveEnrollmentSession: mocks.enrollment,
  assertMutation: mocks.mutation,
}));
vi.mock('@/lib/webchat/public-config', async (orig) => ({ ...(await orig<object>()), widgetGate: (...a: unknown[]) => mocks.gate(...a) }));
import { proxy } from './proxy';
import { ForbiddenError } from '@/lib/auth/errors';
import { readRouteHeader, ROUTE_HEADER } from '@/lib/auth/route-header';
beforeEach(() => {
  vi.clearAllMocks();
  mocks.resolve.mockResolvedValue(null);
  mocks.enrollment.mockResolvedValue(null);
  mocks.mutation.mockResolvedValue(undefined);
  mocks.gate.mockResolvedValue(null);
});
describe('the address for code without the request (v3.2-a)', () => {
  const forged = `${'a'.repeat(64)}./api/billing/subscription`;
  beforeEach(() => vi.stubEnv('AUTH_JWT_PRIVATE_KEY', 'test-key'));
  afterEach(() => vi.unstubAllEnvs());
  it('is always ours on the forwarded request, also when the caller sent one', async () => {
    mocks.resolve.mockResolvedValue({ userId: 'user' });
    for (const path of ['/api/contacts', '/inbox', '/s/my-shop', '/api/public/booking/clinic', '/api/auth/session', '/pricing'])
      for (const headers of [{}, { [ROUTE_HEADER]: forged }, { [ROUTE_HEADER.toUpperCase()]: forged }] as Record<string, string>[]) {
        const response = await proxy(new NextRequest(`https://crm.test${path}?x=1`, { headers: { cookie: 'bnx_access=jwt', ...headers } }));
        const sent = new Headers({ [ROUTE_HEADER]: response.headers.get(`x-middleware-request-${ROUTE_HEADER}`) ?? '' });
        expect(readRouteHeader(sent), path).toBe(path);
        expect(response.headers.get(ROUTE_HEADER)).toBeNull();
      }
  });
  it('is dropped when it cannot be signed', async () => {
    vi.stubEnv('AUTH_JWT_PRIVATE_KEY', '');
    const response = await proxy(new NextRequest('https://crm.test/pricing', { headers: { [ROUTE_HEADER]: forged } }));
    expect(response.headers.get('x-middleware-override-headers')).not.toContain(ROUTE_HEADER);
  });
  it('answers 403 on an API address the member\'s role has no access to', async () => {
    mocks.resolve.mockRejectedValue(new ForbiddenError());
    expect((await proxy(new NextRequest('https://crm.test/api/contacts', { headers: { cookie: 'bnx_access=jwt' } }))).status).toBe(403);
  });
});
describe('proxy cookie protections', () => {
  it('redirects unauthenticated dashboard routes', async () => {
    for (const directory of readdirSync('src/app/(dashboard)', {
      withFileTypes: true,
    }).filter((entry) => entry.isDirectory())) {
      const response = await proxy(
        new NextRequest(`https://crm.test/${directory.name}`)
      );
      expect(response.status, directory.name).toBe(307);
      expect(response.headers.get('location')).toContain('/login');
    }
  });
  it('a signed-out visitor to a ticket comes back to the tickets page after signing in (v2.2-e)', async () => {
    const response = await proxy(new NextRequest('https://crm.test/tickets?ticket=t1'));
    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe('https://crm.test/login?next=%2Ftickets');
  });
  it('allows a refresh-cookie shell without rotating tokens in a GET', async () => {
    const response = await proxy(
      new NextRequest('https://crm.test/dashboard', {
        headers: { cookie: 'bnx_refresh=opaque' },
      })
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('set-cookie')).toBeNull();
  });
  it('keeps a session that may only set up two-step login on that page (v1.4-q)', async () => {
    mocks.enrollment.mockResolvedValue({ userId: 'user', enrollmentOnly: true });
    const open = (path: string, method = 'GET') =>
      proxy(new NextRequest(`https://crm.test${path}`, { method, headers: { cookie: 'bnx_access=jwt' } }));
    for (const path of ['/inbox', '/login']) {
      const response = await open(path);
      expect(response.status, path).toBe(307);
      expect(response.headers.get('location'), path).toContain('/mfa?next=');
    }
    expect((await open('/api/contacts', 'POST')).status).toBe(401);
    expect((await open('/api/auth/mfa-enroll', 'POST')).status).toBe(200);
    expect((await open('/mfa')).status).toBe(200);
  });
  it('lets the phone app ask what its sign-in page may offer without a sign-in', async () => {
    const response = await proxy(new NextRequest('https://crm.test/api/auth/app-options'));
    expect(response.status).toBe(200);
    expect(response.headers.get('set-cookie')).toBeNull();
  });
  it('denies cookie mutations before route work without CSRF', async () => {
    mocks.resolve.mockResolvedValue({ userId: 'user' });
    mocks.mutation.mockRejectedValue(new ForbiddenError('Invalid CSRF token'));
    const response = await proxy(
      new NextRequest('https://crm.test/api/contacts', {
        method: 'POST',
        headers: { cookie: 'bnx_access=jwt' },
      })
    );
    expect(response.status).toBe(403);
    expect(mocks.mutation).toHaveBeenCalled();
  });
  it('checks CSRF and Origin on Copy to a flow before the route runs (V1 P3 row 10b)', async () => {
    mocks.resolve.mockResolvedValue({ userId: 'user' });
    mocks.mutation.mockRejectedValue(new ForbiddenError('Invalid CSRF token'));
    const response = await proxy(
      new NextRequest('https://crm.test/api/automations/0f0f0f0f-0000-4000-8000-000000000001/copy-to-flow', {
        method: 'POST',
        headers: { cookie: 'bnx_access=jwt', origin: 'https://evil.test' },
        body: JSON.stringify({ request_id: '0e0e0e0e-0000-4000-8000-000000000001' }),
      })
    );
    expect(response.status).toBe(403);
    expect(mocks.mutation).toHaveBeenCalled();
  });
  it('returns 401 for expired access so the browser can safely refresh', async () => {
    const response = await proxy(
      new NextRequest('https://crm.test/api/contacts', {
        method: 'POST',
        headers: { cookie: 'bnx_refresh=opaque' },
      })
    );
    expect(response.status).toBe(401);
    expect(mocks.mutation).not.toHaveBeenCalled();
  });
  it('protects the Khaga Support page and its selected conversation', async () => {
    for (const path of ['/support', '/support?c=3f1c2a8e-1111-4a2b-8c3d-000000000001']) {
      const response = await proxy(new NextRequest(`https://crm.test${path}`));
      expect(response.status, path).toBe(307);
      expect(new URL(response.headers.get('location')!).pathname, path).toBe('/login');
    }
  });
  it('protects the staff appointments page', async () => {
    const response = await proxy(new NextRequest('https://crm.test/appointments?tab=services'));
    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toContain('/login');
  });
  it('protects the /whatsapp and /instagram channel sections and their nested pages', async () => {
    for (const path of ['/whatsapp', '/whatsapp/inbox?c=abc', '/whatsapp/flows/abc', '/instagram', '/instagram/inbox', '/instagram/comments', '/instagram/automations/new']) {
      const response = await proxy(new NextRequest(`https://crm.test${path}`));
      expect(response.status, path).toBe(307);
      const location = new URL(response.headers.get('location')!);
      expect(location.pathname, path).toBe('/login');
    }
  });
  it('does not protect a look-alike of a channel section', async () => {
    const response = await proxy(new NextRequest('https://crm.test/instagramx'));
    expect(response.status).toBe(200);
  });
  it('sends a signed-out visitor of a shared report to sign-in and back', async () => {
    const id = '11111111-2222-4333-8444-555555555555';
    const response = await proxy(new NextRequest(`https://crm.test/reports/shared/${id}`));
    expect(response.status).toBe(307);
    const location = new URL(response.headers.get('location')!);
    expect(location.pathname).toBe('/login');
    expect(location.searchParams.get('next')).toBe(`/reports/shared/${id}`);
  });
});
describe('public shop pages', () => {
  it("passes the handle of the address on, over one sent by the client, and keeps the response header", async () => {
    const response = await proxy(new NextRequest('https://crm.test/s/my-shop/no/such/page', { headers: { 'x-shop-handle': 'another-shop', 'accept-language': 'es' } }));
    expect(response.status).toBe(200);
    expect(response.headers.get('x-middleware-request-x-shop-handle')).toBe('my-shop');
    expect(response.headers.get('x-middleware-request-accept-language')).toBe('es');
    expect(response.headers.get('x-shop-handle')).toBeNull();
    expect(response.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
  });
});
describe('open-chat links keep their number through sign-in (v2.1-k)', () => {
  const nextOf = (response: Response) => new URL(response.headers.get('location')!).searchParams.get('next');
  it('keeps only the digits of ?phone= for /inbox/open', async () => {
    const response = await proxy(new NextRequest('https://crm.test/inbox/open?phone=%2B91%2098765-43210&x=1'));
    expect(response.status).toBe(307);
    expect(new URL(response.headers.get('location')!).pathname).toBe('/login');
    expect(nextOf(response)).toBe('/inbox/open?phone=919876543210');
  });
  it('caps the digits and drops an empty number', async () => {
    expect(nextOf(await proxy(new NextRequest(`https://crm.test/inbox/open?phone=${'9'.repeat(40)}`)))).toBe(`/inbox/open?phone=${'9'.repeat(15)}`);
    expect(nextOf(await proxy(new NextRequest('https://crm.test/inbox/open?phone=abc')))).toBe('/inbox/open');
  });
  it('other protected pages still keep only their path', async () => {
    expect(nextOf(await proxy(new NextRequest('https://crm.test/inbox?phone=919876543210&c=x')))).toBe('/inbox');
    expect(nextOf(await proxy(new NextRequest('https://crm.test/contacts?phone=919876543210')))).toBe('/contacts');
  });
  it('the two-step login redirect keeps it too', async () => {
    mocks.enrollment.mockResolvedValue({ userId: 'user', enrollmentOnly: true });
    const response = await proxy(new NextRequest('https://crm.test/inbox/open?phone=+91%2098765', { headers: { cookie: 'bnx_access=jwt' } }));
    const location = new URL(response.headers.get('location')!);
    expect(location.pathname).toBe('/mfa');
    expect(location.searchParams.get('next')).toBe('/inbox/open?phone=9198765');
  });
});

describe('old Automation links (?kind=)', () => {
  const open = (query: string) => proxy(new NextRequest(`https://crm.test/automation${query}`, { headers: { cookie: 'bnx_access=jwt' } }));
  it.each([
    ['?channel=whatsapp&kind=rule', 'https://crm.test/automation/rules?channel=whatsapp'],
    ['?kind=sequence&channel=instagram', 'https://crm.test/automation/sequences?channel=instagram'],
    ['?kind=rule&channel=other', 'https://crm.test/automation/rules'],
  ])('%s answers a real redirect to its tab', async (query, to) => {
    mocks.resolve.mockResolvedValue({ userId: 'user' });
    const response = await open(query);
    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe(to);
  });
  it('leaves My Automations alone and still sends a signed-out visitor to sign-in', async () => {
    mocks.resolve.mockResolvedValue({ userId: 'user' });
    for (const query of ['', '?channel=whatsapp', '?kind=flow']) expect((await open(query)).headers.get('location'), query).toBeNull();
    mocks.resolve.mockResolvedValue(null);
    expect((await open('?kind=rule')).headers.get('location')).toBe('https://crm.test/login?next=%2Fautomation');
  });
});

describe('pages that moved into the Automation section (fix-e)', () => {
  const open = (path: string, method = 'GET', cookie: string | null = 'bnx_access=jwt') =>
    proxy(new NextRequest(`https://crm.test${path}`, { method, headers: cookie ? { cookie } : {} }));
  const moved = [
    ['/whatsapp/automations', '/automation?channel=whatsapp'],
    ['/instagram/automations', '/automation?channel=instagram'],
    ['/instagram/basics', '/automation/basic?channel=instagram'],
  ];
  it.each(moved.flatMap(([from, to]) => ['', '?x=1&channel=whatsapp', '?_rsc=abc'].map((query) => [from + query, to])))(
    '%s answers a real redirect and drops the query',
    async (path, to) => {
      mocks.resolve.mockResolvedValue({ userId: 'user' });
      const response = await open(path);
      expect(response.status).toBe(307);
      expect(response.headers.get('location')).toBe(`https://crm.test${to}`);
    }
  );
  it.each([
    '/instagram/automations/new',
    '/whatsapp/automations/new',
    '/instagram/automations/abc/edit',
    '/instagram/automations/abc/logs',
    '/instagram/basics/x',
    '/instagram/sequences',
    '/automation',
    '/automation/basic?channel=instagram',
  ])('%s still renders', async (path) => {
    mocks.resolve.mockResolvedValue({ userId: 'user' });
    const response = await open(path);
    expect(response.status).toBe(200);
    expect(response.headers.get('location')).toBeNull();
  });
  it('checks sign-in first', async () => {
    const signedOut = await open('/instagram/basics?x=1', 'GET', null);
    expect(signedOut.status).toBe(307);
    const login = new URL(signedOut.headers.get('location')!);
    expect(login.pathname).toBe('/login');
    expect(login.searchParams.get('next')).toBe('/instagram/basics');

    const shell = await open('/instagram/automations', 'GET', 'bnx_refresh=opaque');
    expect(shell.status).toBe(307);
    expect(shell.headers.get('location')).toBe('https://crm.test/automation?channel=instagram');
    expect(shell.headers.get('set-cookie')).toBeNull();

    mocks.enrollment.mockResolvedValue({ userId: 'user', enrollmentOnly: true });
    expect((await open('/whatsapp/automations')).headers.get('location')).toContain('/mfa?next=');
  });
  it('redirects page loads only', async () => {
    mocks.resolve.mockResolvedValue({ userId: 'user' });
    expect((await open('/instagram/automations', 'POST')).headers.get('location')).toBeNull();
    const head = await open('/instagram/automations', 'HEAD');
    expect(head.status).toBe(307);
    expect(head.headers.get('location')).toBe('https://crm.test/automation?channel=instagram');
  });
  it.each([
    '/inbox',
    '/inbox?filter=unassigned',
    '/inbox?c=11111111-2222-4333-8444-555555555555',
    '/whatsapp/inbox?c=x',
    '/instagram/inbox?c=x',
  ])('%s is left to its page, which reads the database', async (path) => {
    mocks.resolve.mockResolvedValue({ userId: 'user' });
    expect((await open(path)).headers.get('location')).toBeNull();
    expect(mocks.resolve).toHaveBeenCalledTimes(1);
    expect(mocks.gate).not.toHaveBeenCalled();
  });
});

describe('public booking exemption', () => {
  const post = (cookie?: string) =>
    proxy(
      new NextRequest('https://crm.test/api/public/booking/clinic', {
        method: 'POST',
        headers: cookie ? { cookie } : {},
      })
    );
  it('passes an anonymous POST to the route', async () => {
    const response = await post();
    expect(response.status).toBe(200);
    expect(mocks.resolve).not.toHaveBeenCalled();
  });
  it('passes a POST with a live staff session and no CSRF header to the route', async () => {
    mocks.resolve.mockResolvedValue({ userId: 'user' });
    mocks.mutation.mockRejectedValue(new ForbiddenError('Invalid CSRF token'));
    const response = await post('bnx_access=jwt');
    expect(response.status).toBe(200);
    expect(mocks.mutation).not.toHaveBeenCalled();
  });
  it('passes a POST with an expired session cookie to the route', async () => {
    const response = await post('bnx_refresh=opaque');
    expect(response.status).toBe(200);
  });
  it('leaves the public pages and the manage API unauthenticated', async () => {
    for (const path of ['/book/clinic', '/my-booking/abc', '/api/public/booking/manage/abc'])
      expect((await proxy(new NextRequest(`https://crm.test${path}`))).status, path).toBe(200);
  });
  it('does not exempt a look-alike prefix', async () => {
    const response = await proxy(
      new NextRequest('https://crm.test/api/public/bookingx', {
        method: 'POST',
        headers: { cookie: 'bnx_refresh=opaque' },
      })
    );
    expect(response.status).toBe(401);
  });
});
describe('incoming webhook link exemption (v1.2-d)', () => {
  const post = (url: string) =>
    proxy(new NextRequest(`https://crm.test${url}`, { method: 'POST', headers: { cookie: 'bnx_access=jwt' } }));
  const path = `/api/hooks/in/bhk_${'a'.repeat(43)}`;
  afterEach(() => vi.unstubAllEnvs());
  it('passes a POST with a staff session cookie and no CSRF header to the route while the switch is on', async () => {
    vi.stubEnv('INCOMING_HOOKS_ENABLED', 'true');
    mocks.resolve.mockResolvedValue({ userId: 'user' });
    mocks.mutation.mockRejectedValue(new ForbiddenError('Invalid CSRF token'));
    expect((await post(path)).status).toBe(200);
    expect(mocks.resolve).not.toHaveBeenCalled();
    expect(mocks.mutation).not.toHaveBeenCalled();
    // Only the public address: the settings API and look-alikes keep the session and CSRF checks.
    expect((await post('/api/account/incoming-hooks')).status).toBe(403);
    expect((await post('/api/hooks/inner')).status).toBe(403);
  });
  it('handles the same request exactly as before while the switch is off', async () => {
    vi.stubEnv('INCOMING_HOOKS_ENABLED', '');
    mocks.resolve.mockResolvedValue({ userId: 'user' });
    mocks.mutation.mockRejectedValue(new ForbiddenError('Invalid CSRF token'));
    expect((await post(path)).status).toBe(403);
  });
});

describe('stop promotional SMS (v2.3-b)', () => {
  it('passes the button with a stale staff cookie to the route, whatever the switches say, and nothing that only looks like it', async () => {
    const post = (url: string) => proxy(new NextRequest(`https://crm.test${url}`, { method: 'POST', headers: { cookie: 'bnx_access=stale' } }));
    expect((await post('/api/public/sms-stop/Ab3dE6gH9k')).status).toBe(200);
    expect(mocks.resolve).not.toHaveBeenCalled();
    expect((await post('/api/public/sms-stopx/Ab3dE6gH9k')).status).toBe(401);
    expect((await proxy(new NextRequest('https://crm.test/u/Ab3dE6gH9k'))).status).toBe(200);
  });
});

describe('public status page exemption (v1.4-n)', () => {
  const post = (url: string) => proxy(new NextRequest(`https://crm.test${url}`, { method: 'POST', headers: { cookie: 'bnx_access=stale' } }));
  afterEach(() => vi.unstubAllEnvs());
  it('passes one-click unsubscribe with a stale staff cookie to the route while the page is served in the app', async () => {
    vi.stubEnv('STATUS_PAGE_ENABLED', 'true');
    expect((await post('/api/public/status/unsubscribe?t=x')).status).toBe(200);
    expect(mocks.resolve).not.toHaveBeenCalled();
    // Look-alikes and the console API keep the session checks.
    expect((await post('/api/public/statusx')).status).toBe(401);
    expect((await post('/api/platform/status/incidents')).status).toBe(401);
  });
  it('handles the same request exactly as before while the switch is off or an outside page is used', async () => {
    vi.stubEnv('STATUS_PAGE_ENABLED', '');
    expect((await post('/api/public/status/unsubscribe?t=x')).status).toBe(401);
    vi.stubEnv('STATUS_PAGE_ENABLED', 'true');
    vi.stubEnv('STATUS_PAGE_URL', 'https://status.example.test');
    expect((await post('/api/public/status/unsubscribe?t=x')).status).toBe(401);
  });
});

describe('tracked chat links (v1.3-j)', () => {
  const get = (ip = '203.0.113.50') => proxy(new NextRequest('https://crm.test/c/ABC2345', { headers: { 'x-forwarded-for': ip, cookie: 'bnx_access=jwt' } }));
  afterEach(() => vi.unstubAllEnvs());
  it('passes a visitor without a session lookup; over the burst it still passes, marked as not counted', async () => {
    vi.stubEnv('CHAT_SOURCE_TRACKING_ENABLED', 'true');
    for (let i = 0; i < 120; i++) expect((await get()).headers.get('x-middleware-next')).toBe('1');
    const marker = 'x-middleware-request-x-chat-link-uncounted';
    const over = await get();
    expect([over.status, over.headers.get('x-middleware-next'), over.headers.get(marker)]).toEqual([200, '1', '1']);
    // Another address is counted, whatever marker it sends itself.
    const other = await proxy(new NextRequest('https://crm.test/c/ABC2345', { headers: { 'x-forwarded-for': '203.0.113.51', 'x-chat-link-uncounted': '1' } }));
    expect([other.headers.get('x-middleware-next'), other.headers.get(marker)]).toEqual(['1', null]);
    expect(mocks.resolve).not.toHaveBeenCalled();
  });
  it('does nothing new while the switch is off', async () => {
    vi.stubEnv('CHAT_SOURCE_TRACKING_ENABLED', '');
    expect((await get()).headers.get('x-middleware-next')).toBe('1');
    expect(mocks.resolve).not.toHaveBeenCalled();
  });
});

describe('website chat visitor API exemption (v1.2-w2)', () => {
  const path = '/api/public/webchat/wk_abcdefghijklmnopqrstuvwx/messages';
  const post = (url: string, cookie = 'bnx_access=jwt') =>
    proxy(new NextRequest(`https://crm.test${url}`, { method: 'POST', headers: { cookie } }));
  afterEach(() => vi.unstubAllEnvs());
  it('passes a POST with a staff session cookie and no CSRF header to the route while the switch is on', async () => {
    vi.stubEnv('WEBCHAT_ENABLED', 'true');
    mocks.resolve.mockResolvedValue({ userId: 'user' });
    mocks.mutation.mockRejectedValue(new ForbiddenError('Invalid CSRF token'));
    const response = await post(path);
    expect(response.status).toBe(200);
    expect(mocks.resolve).not.toHaveBeenCalled();
    expect(mocks.mutation).not.toHaveBeenCalled();
  });
  it('handles the same request exactly as before while the switch is off', async () => {
    vi.stubEnv('WEBCHAT_ENABLED', '');
    mocks.resolve.mockResolvedValue({ userId: 'user' });
    mocks.mutation.mockRejectedValue(new ForbiddenError('Invalid CSRF token'));
    expect((await post(path)).status).toBe(403);
    mocks.resolve.mockResolvedValue(null);
    expect((await post(path, 'bnx_refresh=opaque')).status).toBe(401);
  });
  it('does not exempt a look-alike prefix', async () => {
    vi.stubEnv('WEBCHAT_ENABLED', 'true');
    expect((await post('/api/public/webchatx', 'bnx_refresh=opaque')).status).toBe(401);
  });
  it('passes the v1.2-w3 uploads and media paths only while the switch is on', async () => {
    const uploads = '/api/public/webchat/wk_abcdefghijklmnopqrstuvwx/uploads?client_message_id=00000000-0000-4000-8000-000000000000';
    const media = '/api/public/webchat/wk_abcdefghijklmnopqrstuvwx/media/00000000-0000-4000-8000-000000000000?e=1&s=x';
    mocks.resolve.mockResolvedValue({ userId: 'user' });
    mocks.mutation.mockRejectedValue(new ForbiddenError('Invalid CSRF token'));
    vi.stubEnv('WEBCHAT_ENABLED', 'true');
    expect((await post(uploads)).status).toBe(200);
    expect((await proxy(new NextRequest(`https://crm.test${media}`))).status).toBe(200);
    expect(mocks.mutation).not.toHaveBeenCalled();
    vi.stubEnv('WEBCHAT_ENABLED', '');
    expect((await post(uploads)).status).toBe(403);
    mocks.resolve.mockResolvedValue(null);
    expect((await post(uploads, 'bnx_refresh=opaque')).status).toBe(401);
    // A GET is not a mutation: off, it reaches the route as before, which answers 404 first thing.
  });
});

describe('staging noindex header (v1.1-a)', () => {
  it('sets X-Robots-Tag only when APP_ENV is staging', async () => {
    vi.stubEnv('APP_ENV', '');
    expect((await proxy(new NextRequest('https://crm.test/s/shop'))).headers.get('X-Robots-Tag')).toBeNull();
    vi.stubEnv('APP_ENV', 'staging');
    try {
      expect((await proxy(new NextRequest('https://crm.test/s/shop'))).headers.get('X-Robots-Tag')).toBe('noindex, nofollow');
    } finally { vi.unstubAllEnvs(); }
  });

  it('answers robots.txt with Disallow: / only in staging; production falls through to the static file', async () => {
    vi.stubEnv('APP_ENV', '');
    const prod = await proxy(new NextRequest('https://crm.test/robots.txt'));
    expect(prod.headers.get('x-middleware-next')).toBe('1');
    vi.stubEnv('APP_ENV', 'staging');
    try {
      const staging = await proxy(new NextRequest('https://crm.test/robots.txt'));
      expect(staging.status).toBe(200);
      expect(await staging.text()).toBe('User-Agent: *\nDisallow: /\n');
    } finally { vi.unstubAllEnvs(); }
  });
});

describe('website chat widget and frame (v1.2-w4)', () => {
  const KEY = 'wk_abcdefghijklmnopqrstuvwx';
  const frame = (headers: Record<string, string> = {}, path = `/widget/frame/${KEY}`) =>
    proxy(new NextRequest(`https://crm.test${path}`, { headers: { 'x-forwarded-for': '203.0.113.9', ...headers } }));
  afterEach(() => vi.unstubAllEnvs());

  it('answers 404 for the loader while the switch is off and passes it through while on', async () => {
    // v2.2-f: the pop-up script needs both switches.
    for (const [chat, popups, exists] of [['true', '', false], ['', 'true', false], ['true', 'true', true]] as const) {
      vi.stubEnv('WEBCHAT_ENABLED', chat);
      vi.stubEnv('WEBCHAT_POPUPS_ENABLED', popups);
      const response = await proxy(new NextRequest('https://crm.test/widget/popups-v1.js'));
      expect(response.status === 404, `${chat}/${popups}`).toBe(!exists);
      if (exists) expect(response.headers.get('location')).toBeNull();
    }
    vi.stubEnv('WEBCHAT_ENABLED', '');
    const off = await proxy(new NextRequest('https://crm.test/widget/v1.js'));
    expect(off.status).toBe(404);
    expect(off.headers.get('cache-control')).toBe('no-store');
    vi.stubEnv('WEBCHAT_ENABLED', 'true');
    const on = await proxy(new NextRequest('https://crm.test/widget/v1.js'));
    expect(on.status).toBe(200);
    expect(on.headers.get('x-middleware-next')).toBe('1');
  });

  it('keeps DENY and an enforced frame-ancestors none while the switch is off, without a gate call', async () => {
    vi.stubEnv('WEBCHAT_ENABLED', '');
    const response = await frame();
    expect(response.headers.get('x-frame-options')).toBe('DENY');
    expect(response.headers.get('content-security-policy')).toBe("frame-ancestors 'none'");
    expect(mocks.gate).not.toHaveBeenCalled();
  });

  it('keeps DENY for an unknown widget and never forwards a client-sent frame marker', async () => {
    vi.stubEnv('WEBCHAT_ENABLED', 'true');
    const response = await frame({ 'x-webchat-frame': '1' });
    expect(response.headers.get('x-frame-options')).toBe('DENY');
    expect(response.headers.get('content-security-policy')).toBe("frame-ancestors 'none'");
    expect(response.headers.get('x-middleware-request-x-webchat-frame')).toBeNull();
    expect(mocks.gate).toHaveBeenCalledWith(KEY);
  });

  it('lets the allowed domains frame a live widget and marks the request for the layout', async () => {
    vi.stubEnv('WEBCHAT_ENABLED', 'true');
    mocks.gate.mockResolvedValue({ accountId: 'a', widgetId: 'w', allowedDomains: ['shop.example.com'], away: false });
    const response = await frame({ cookie: 'bnx_access=jwt' });
    expect(response.headers.get('content-security-policy')).toBe("frame-ancestors 'self' https://shop.example.com http://shop.example.com");
    expect(response.headers.get('x-frame-options')).toBeNull();
    expect(response.headers.get('x-middleware-request-x-webchat-frame')).toBe('1');
    expect(response.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
    // A staff cookie on the frame never triggers a session lookup.
    expect(mocks.resolve).not.toHaveBeenCalled();
  });

  it.each([['off', ''], ['on', 'true']])('keeps DENY on other spellings of the frame path with the switch %s', async (_label, value) => {
    vi.stubEnv('WEBCHAT_ENABLED', value);
    mocks.gate.mockResolvedValue({ accountId: 'a', widgetId: 'w', allowedDomains: ['shop.example.com'], away: false });
    for (const path of [`/WIDGET/FRAME/${KEY}`, `/Widget/frame/${KEY}`, '/widget/frame/', `/widget/frame/${KEY}/x`]) {
      const response = await frame({ 'x-webchat-frame': '1' }, path);
      expect(response.headers.get('x-frame-options'), path).toBe('DENY');
      expect(response.headers.get('content-security-policy'), path).toBe("frame-ancestors 'none'");
      expect(response.headers.get('x-middleware-request-x-webchat-frame'), path).toBeNull();
    }
    expect(mocks.gate).not.toHaveBeenCalled();
  });

  it('does not treat a look-alike path as the frame', async () => {
    vi.stubEnv('WEBCHAT_ENABLED', 'true');
    const response = await proxy(new NextRequest(`https://crm.test/widget/framex/${KEY}`));
    expect(response.headers.get('x-frame-options')).toBeNull();
    expect(response.headers.get('content-security-policy')).toBeNull();
    expect(mocks.gate).not.toHaveBeenCalled();
  });
});

describe('the phone app\'s hand-off (MOBILE_HANDOFF_ENABLED)', () => {
  it('gives the page a strict policy with a fresh nonce, no referrer and the small catalogue, without a session lookup', async () => {
    const open = (path: string) => proxy(new NextRequest(`https://crm.test${path}`, { headers: { cookie: 'bnx_access=jwt', 'x-webchat-frame': '1' } }));
    const first = await open('/m/handoff/abc'), second = await open('/m/handoff/abc');
    const csp = first.headers.get('content-security-policy')!;
    expect(csp).toMatch(/script-src 'self' 'nonce-[A-Za-z0-9+/=]+' https:\/\/connect\.facebook\.net/);
    expect(csp.match(/script-src [^;]*/)![0]).not.toContain('unsafe-inline');
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(second.headers.get('content-security-policy')).not.toBe(csp);
    expect(first.headers.get('x-middleware-request-content-security-policy')).toBe(csp);
    expect(csp).toContain(`'nonce-${first.headers.get('x-middleware-request-x-nonce')}'`);
    expect(first.headers.get('x-middleware-request-x-webchat-frame')).toBe('handoff');
    expect(first.headers.get('referrer-policy')).toBe('no-referrer');
    expect(mocks.resolve).not.toHaveBeenCalled();
    // A look-alike is an ordinary page.
    expect((await open('/m/handoffs')).headers.get('content-security-policy')).toBeNull();
  });

  it('lets exactly the completion route through beside a website sign-in; every other path under /api/mobile keeps the check', async () => {
    const post = (path: string) => proxy(new NextRequest(`https://crm.test${path}`, { method: 'POST', headers: { cookie: 'bnx_access=stale' } }));
    expect((await post('/api/mobile/handoff/complete')).headers.get('x-middleware-next')).toBe('1');
    expect(mocks.resolve).not.toHaveBeenCalled();
    for (const path of ['/api/mobile/handoff', '/api/mobile/handoff/complete/x', '/api/mobile/handoff/completed']) expect((await post(path)).status, path).toBe(401);
  });

  it('lets a provider\'s answer through to its callback in a browser with a hand-off cookie, whatever the website sign-in there may do', async () => {
    vi.stubEnv('MOBILE_HANDOFF_ENABLED', 'true');
    const get = (path: string, cookie = 'bnx_handoff_callback=v', method = 'GET') => proxy(new NextRequest(`https://crm.test${path}`, { method, headers: { cookie: `bnx_access=x; ${cookie}` } }));
    mocks.resolve.mockRejectedValue(new ForbiddenError());
    for (const path of ['shopify', 'google-sheets', 'zoom', 'crm/hubspot'].map((name) => `/api/integrations/${name}/callback`)) {
      expect((await get(path)).headers.get('x-middleware-next'), path).toBe('1');
      expect((await get(path, 'other=1')).status, path).toBe(403);
      expect((await get(path, undefined, 'POST')).status, path).toBe(403);
    }
    for (const path of ['/api/integrations/shopify', '/api/integrations/crm/hubspot/callback/x', '/api/contacts/search']) expect((await get(path)).status, path).toBe(403);
    vi.stubEnv('MOBILE_HANDOFF_ENABLED', '');
    expect((await get('/api/integrations/zoom/callback')).status).toBe(403);
  });
});
