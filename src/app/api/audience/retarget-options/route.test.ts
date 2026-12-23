import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AudienceNotFoundError } from '@/lib/audience/filter';

const h = vi.hoisted(() => ({ account: vi.fn(), forms: vi.fn(), buttons: vi.fn() }));
vi.mock('@/lib/auth/account', async (original) => ({ ...(await original<object>()), requireRole: h.account }));
vi.mock('@/lib/audience/retarget-options', () => ({ choiceForms: h.forms, campaignButtons: h.buttons }));
import { ForbiddenError } from '@/lib/auth/errors';
import { GET } from './route';

const campaign = '00000000-0000-4000-8000-000000000001';
const scope = { accountId: '00000000-0000-4000-8000-0000000000aa', userId: '00000000-0000-4000-8000-0000000000bb', role: 'agent' };
const get = (query = '') => GET(new Request(`http://localhost/api/audience/retarget-options${query}`));

describe('GET /api/audience/retarget-options', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv('AUDIENCE_TOOLS_ENABLED', 'true');
    h.account.mockResolvedValue(scope);
    h.forms.mockResolvedValue([{ id: 'f1' }]);
    h.buttons.mockResolvedValue(['Yes']);
  });
  afterEach(() => vi.unstubAllEnvs());

  it('is a plain 404 before the session while the switch is off', async () => {
    vi.stubEnv('AUDIENCE_TOOLS_ENABLED', '');
    expect((await get()).status).toBe(404);
    expect(h.account).not.toHaveBeenCalled();
  });
  it('answers the forms, or one campaign\'s buttons', async () => {
    const forms = await get();
    expect(await forms.json()).toEqual({ forms: [{ id: 'f1' }] });
    expect(forms.headers.get('cache-control')).toBe('private, no-store');
    expect(await (await get(`?broadcastId=${campaign}`)).json()).toEqual({ buttons: ['Yes'] });
    expect(h.buttons).toHaveBeenCalledWith(scope, campaign);
    expect(h.account).toHaveBeenCalledWith('agent');
  });
  it('refuses a viewer, a bad campaign id and another workspace\'s campaign', async () => {
    h.account.mockRejectedValueOnce(new ForbiddenError('Insufficient workspace role'));
    expect((await get()).status).toBe(403);
    expect((await get('?broadcastId=x')).status).toBe(404);
    expect(h.buttons).not.toHaveBeenCalled();
    h.buttons.mockRejectedValueOnce(new AudienceNotFoundError('Campaign is unavailable in this workspace'));
    expect((await get(`?broadcastId=${campaign}`)).status).toBe(404);
  });
});
