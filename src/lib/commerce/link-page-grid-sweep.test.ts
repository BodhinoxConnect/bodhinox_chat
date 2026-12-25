// v2.4-e2: the grid sweep's schedule, its switch, the missing-function guard and the per-slot dedupe.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ query: vi.fn(), exec: vi.fn(), config: vi.fn() }));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({ $queryRaw: h.query, $executeRaw: h.exec }) }));
vi.mock('@/lib/instagram/config', () => ({ instagramConfig: h.config }));

import { LINK_PAGE_GRID_INTERVAL_MS, resetLinkPageGridScheduleForTests, scheduleLinkPageGridRefresh } from './link-page-grid-sweep';

const A = '0b6f8a3e-1d2c-4b5a-9e8f-7a6b5c4d3e2f';
const B = '1b6f8a3e-1d2c-4b5a-9e8f-7a6b5c4d3e2f';

beforeEach(() => {
  resetLinkPageGridScheduleForTests();
  vi.stubEnv('LINK_PAGE_V2_ENABLED', 'true');
  h.config.mockReturnValue({});
  h.query.mockResolvedValue([{ account_id: A }, { account_id: B }]);
  h.exec.mockResolvedValue(1);
});
afterEach(() => { vi.unstubAllEnvs(); vi.resetAllMocks(); });

describe('scheduleLinkPageGridRefresh', () => {
  it('queues one job per listed workspace, deduped per 6-hour slot, and waits out the interval', async () => {
    const now = LINK_PAGE_GRID_INTERVAL_MS * 1000 + 5;
    expect(await scheduleLinkPageGridRefresh(now)).toBe(2);
    const keys = h.exec.mock.calls.map((call) => call[3]);
    expect(keys).toEqual([`lpgrid:${A}:1000`, `lpgrid:${B}:1000`]);
    expect(h.exec.mock.calls[0][1]).toBe('commerce.link_page_grid');
    expect(await scheduleLinkPageGridRefresh(now + LINK_PAGE_GRID_INTERVAL_MS - 10)).toBe(0);
    expect(await scheduleLinkPageGridRefresh(now + LINK_PAGE_GRID_INTERVAL_MS)).toBe(2);
    expect(h.exec.mock.calls.at(-1)?.[3]).toBe(`lpgrid:${B}:1001`);
  });

  it('queries nothing while the switch is off or Instagram is not configured', async () => {
    vi.stubEnv('LINK_PAGE_V2_ENABLED', '');
    expect(await scheduleLinkPageGridRefresh(1, true)).toBe(0);
    vi.stubEnv('LINK_PAGE_V2_ENABLED', 'true');
    h.config.mockReturnValue(null);
    expect(await scheduleLinkPageGridRefresh(2, true)).toBe(0);
    expect(h.query).not.toHaveBeenCalled();
    expect(h.exec).not.toHaveBeenCalled();
  });

  it('logs a missing lookup function once and queues nothing', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    h.query.mockRejectedValue(new Error('function crm_accounts_for_link_page_grid() does not exist'));
    expect(await scheduleLinkPageGridRefresh(1, true)).toBe(0);
    expect(await scheduleLinkPageGridRefresh(2, true)).toBe(0);
    expect(log).toHaveBeenCalledTimes(1);
    expect(h.exec).not.toHaveBeenCalled();
    log.mockRestore();
  });
});
