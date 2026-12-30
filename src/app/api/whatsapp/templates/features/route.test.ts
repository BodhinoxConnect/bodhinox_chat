import { afterEach, expect, it, vi } from 'vitest';
import { UnauthorizedError } from '@/lib/auth/errors';

const session = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/session', () => ({ requireSession: session }));
import { GET } from './route';

const get = () => GET(new Request('http://localhost/api/whatsapp/templates/features'));
afterEach(() => { vi.unstubAllEnvs(); session.mockReset(); });

it('says which extras are on, only for exactly "true"', async () => {
  session.mockResolvedValue({ accountId: 'a', userId: 'u', role: 'viewer' });
  vi.stubEnv('TEMPLATE_ORGANISE_ENABLED', '');
  vi.stubEnv('TEMPLATE_ONE_TAP_ENABLED', '1');
  vi.stubEnv('PRODUCT_TEMPLATES_ENABLED', 'yes');
  vi.stubEnv('TEMPLATE_HELP_ENABLED', '1');
  vi.stubEnv('TEMPLATE_UNPAUSE_ENABLED', 'TRUE');
  expect(await (await get()).json()).toEqual({ organise: false, one_tap: false, products: false, help: false, unpause: false });
  vi.stubEnv('TEMPLATE_ORGANISE_ENABLED', 'true');
  vi.stubEnv('TEMPLATE_ONE_TAP_ENABLED', 'true');
  vi.stubEnv('PRODUCT_TEMPLATES_ENABLED', 'true');
  vi.stubEnv('TEMPLATE_HELP_ENABLED', 'true');
  expect(await (await get()).json()).toEqual({ organise: true, one_tap: true, products: true, help: true, unpause: false });
  vi.stubEnv('TEMPLATE_UNPAUSE_ENABLED', 'true');
  expect((await (await get()).json()).unpause).toBe(true);
});

it('needs a session', async () => {
  session.mockRejectedValue(new UnauthorizedError());
  expect((await get()).status).toBe(401);
});
