import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('@/lib/db/prisma', () => ({ getPrisma: () => ({ $queryRaw: h.query }) }));
import { bannerIncident, forgetPublicStatus, healthHint, loadPublicStatus, resetPublicStatusForTests } from './public';

const row = (over = {}) => ({ id: 'i', title: 'Slow sends', components: ['whatsapp'], impact: 'degraded', worst_impact: 'major_outage', phase: 'monitoring',
  started_at: '2027-03-10T10:00:00Z', resolved_at: null, updates: [{ id: 'u', phase: 'monitoring', impact: 'degraded', components: ['whatsapp'], body: 'Fix in place', created_at: '2027-03-10T11:00:00Z' }], ...over });

beforeEach(() => { vi.useFakeTimers(); resetPublicStatusForTests(); h.query.mockReset(); vi.spyOn(console, 'error').mockImplementation(() => undefined); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('public status reads', () => {
  it('reads once per 15 seconds, also for callers at the same time', async () => {
    h.query.mockResolvedValue([{ list: [row()] }]);
    const answers = await Promise.all([loadPublicStatus(), loadPublicStatus(), loadPublicStatus()]);
    await loadPublicStatus();
    expect(h.query).toHaveBeenCalledTimes(1);
    expect(answers[0]).toMatchObject({ unavailable: false, stale: false, incidents: [{ title: 'Slow sends', worstImpact: 'major_outage' }] });
    vi.advanceTimersByTime(15_001);
    await loadPublicStatus();
    expect(h.query).toHaveBeenCalledTimes(2);
    forgetPublicStatus();
    await loadPublicStatus();
    expect(h.query).toHaveBeenCalledTimes(3);
  });
  it('serves the last good copy as stale on an error, without asking again at once or leaking it', async () => {
    h.query.mockResolvedValueOnce([{ list: [row()] }]);
    await loadPublicStatus();
    vi.advanceTimersByTime(15_001);
    h.query.mockRejectedValue(new Error('connect to db.internal refused'));
    expect(await loadPublicStatus()).toMatchObject({ unavailable: false, stale: true, incidents: [{ id: 'i' }] });
    await loadPublicStatus();
    expect(h.query).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain('db.internal');
  });
  it('is unavailable when nothing was ever read, and the banner and the hint are then empty', async () => {
    h.query.mockRejectedValue(new Error('down'));
    expect(await loadPublicStatus()).toEqual({ unavailable: true });
    expect(await bannerIncident()).toBeNull();
    expect(await healthHint()).toBeNull();
  });
  it('a read that began before a staff change does not overwrite what came after it', async () => {
    let finish: (v: unknown) => void = () => undefined;
    h.query.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; })).mockResolvedValueOnce([{ list: [row({ title: 'New' })] }]);
    const early = loadPublicStatus();
    forgetPublicStatus();
    await loadPublicStatus();
    finish([{ list: [] }]);
    await early;
    expect(await loadPublicStatus()).toMatchObject({ incidents: [{ title: 'New' }] });
  });
  it('the banner shows the worst open incident', async () => {
    h.query.mockResolvedValue([{ list: [row(), row({ title: 'Down', impact: 'major_outage' }), row({ title: 'Old', impact: 'major_outage', resolved_at: '2027-03-10T12:00:00Z' })] }]);
    expect(await bannerIncident()).toEqual({ title: 'Down', impact: 'major_outage', url: '/status' });
  });
  it('asks for the hint at most once a minute', async () => {
    h.query.mockResolvedValue([{ slow: true }]);
    expect(await healthHint()).toBe(true);
    vi.advanceTimersByTime(59_000);
    await healthHint();
    expect(h.query).toHaveBeenCalledTimes(1);
  });
});
