import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UnauthorizedError } from '@/lib/auth/errors';

const h = vi.hoisted(() => ({ session: vi.fn() }));
vi.mock('@/lib/auth/session', () => ({ requireSession: h.session }));
import { GET } from './route';

const request = () => new Request('http://localhost/api/broadcasts/personalise');
const switches = (fallback: string, media: string) => {
  vi.stubEnv('CAMPAIGN_FALLBACK_VALUES_ENABLED', fallback);
  vi.stubEnv('CAMPAIGN_MEDIA_PER_PERSON_ENABLED', media);
};

describe('GET /api/broadcasts/personalise', () => {
  beforeEach(() => { h.session.mockReset().mockResolvedValue({ accountId: randomUUID(), userId: randomUUID(), role: 'agent' }); });
  afterEach(() => vi.unstubAllEnvs());

  it('is a plain 404 before the session while both switches are off', async () => {
    switches('', 'false');
    expect((await GET(request())).status).toBe(404);
    expect(h.session).not.toHaveBeenCalled();
  });

  it('says which part is on', async () => {
    for (const [fallback, media] of [['true', ''], ['', 'true'], ['true', 'true']]) {
      switches(fallback, media);
      const response = await GET(request());
      expect(response.headers.get('cache-control')).toBe('private, no-store');
      expect(await response.json()).toEqual({ fallback_values: fallback === 'true', media_per_person: media === 'true' });
    }
  });

  it('tells the wizard about recommended products, also when nothing else is on (backlog 357)', async () => {
    switches('', '');
    vi.stubEnv('PRODUCT_PICKS_ENABLED', 'true');
    expect(await (await GET(request())).json()).toMatchObject({ product_picks: true });
  });

  it('tells the wizard about product templates, also when nothing else is on', async () => {
    switches('', '');
    vi.stubEnv('PRODUCT_TEMPLATES_ENABLED', 'true');
    expect(await (await GET(request())).json()).toMatchObject({ product_templates: true });
  });

  it('tells the wizard that it can choose who gets the replies, also when nothing else is on', async () => {
    switches('', '');
    vi.stubEnv('CAMPAIGN_REPLY_ROUTING_ENABLED', 'TRUE');
    expect((await GET(request())).status).toBe(404);
    vi.stubEnv('CAMPAIGN_REPLY_ROUTING_ENABLED', 'true');
    expect(await (await GET(request())).json()).toMatchObject({ reply_routing: true });
  });

  it('tells the wizard about a time per person, also when nothing else is on', async () => {
    switches('', '');
    vi.stubEnv('CAMPAIGN_LOCAL_TIME_ENABLED', '1');
    expect((await GET(request())).status).toBe(404);
    vi.stubEnv('CAMPAIGN_LOCAL_TIME_ENABLED', 'true');
    expect(await (await GET(request())).json()).toMatchObject({ local_time: true });
  });

  it('tells the wizard about several numbers, also when nothing else is on', async () => {
    switches('', '');
    vi.stubEnv('CAMPAIGN_MULTI_NUMBER_ENABLED', '1');
    expect((await GET(request())).status).toBe(404);
    vi.stubEnv('CAMPAIGN_MULTI_NUMBER_ENABLED', 'true');
    expect(await (await GET(request())).json()).toMatchObject({ multi_number: true });
  });

  it('tells the wizard about opt-in and countries, also when nothing else is on', async () => {
    switches('', '');
    vi.stubEnv('CAMPAIGN_AUDIENCE_LIMITS_ENABLED', '1');
    expect((await GET(request())).status).toBe(404);
    vi.stubEnv('CAMPAIGN_AUDIENCE_LIMITS_ENABLED', 'true');
    expect(await (await GET(request())).json()).toMatchObject({ audience_limits: true });
  });

  it('tells the wizard about saved messages, flows and a later time on Instagram, also when nothing else is on', async () => {
    switches('', '');
    vi.stubEnv('INSTAGRAM_CAMPAIGN_CONTENT_ENABLED', '1');
    expect((await GET(request())).status).toBe(404);
    vi.stubEnv('INSTAGRAM_CAMPAIGN_CONTENT_ENABLED', 'true');
    expect(await (await GET(request())).json()).toMatchObject({ instagram_content: true });
  });

  it('needs a session and the agent role', async () => {
    switches('true', 'true');
    h.session.mockResolvedValueOnce({ accountId: randomUUID(), userId: randomUUID(), role: 'viewer' });
    expect((await GET(request())).status).toBe(403);
    h.session.mockRejectedValueOnce(new UnauthorizedError());
    expect((await GET(request())).status).toBe(401);
  });
});
