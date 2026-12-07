import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readAssessment, resetAssessmentStoreForTests } from './assessment-store';
import { chipReading } from './header-lead-chip';

vi.mock('@/lib/auth/client', () => ({ authFetch: () => { throw new Error('tests pass a fetcher'); } }));

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const stored = (patch: Record<string, unknown> = {}) => ({
  enabled: true,
  assessment: { intent: 'purchase', intent_confidence: 0.9, lead_score: 82, source: 'model', rationale: 'r', created_at: '2026-12-07T00:00:00Z', qualification: {}, ...patch },
});

beforeEach(() => resetAssessmentStoreForTests());

describe('readAssessment (shared by the header chip and the contact panel, R8)', () => {
  it('joins a read in flight, so opening a chat fetches once', async () => {
    const fetcher = vi.fn(async () => json(200, stored()));
    const [chip, panel] = await Promise.all([readAssessment('c1', 60_000, fetcher), readAssessment('c1', 10_000, fetcher)]);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledWith('/api/ai/assess/conversation/c1');
    expect(chip).toEqual(panel);
  });

  it('reuses a recent read and re-reads once it is older than the caller allows', async () => {
    let now = 1_000;
    const fetcher = vi.fn(async () => json(200, stored()));
    await readAssessment('c1', 60_000, fetcher, () => now);
    now += 30_000;
    await readAssessment('c1', 60_000, fetcher, () => now);
    expect(fetcher).toHaveBeenCalledTimes(1);
    now += 31_000;
    await readAssessment('c1', 60_000, fetcher, () => now);
    expect(fetcher).toHaveBeenCalledTimes(2);
    // A forced read (the panel's refresh) always fetches.
    await readAssessment('c1', 0, fetcher, () => now + 1);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it('keeps conversations apart', async () => {
    const fetcher = vi.fn(async (url: string) => json(200, stored({ lead_score: url.endsWith('c2') ? 10 : 90 })));
    const one = await readAssessment('c1', 60_000, fetcher);
    const two = await readAssessment('c2', 60_000, fetcher);
    expect(chipReading(one)?.score).toBe(90);
    expect(chipReading(two)?.score).toBe(10);
  });

  it('reads 403/404 as hidden and a failed read as nothing new', async () => {
    expect(await readAssessment('c1', 0, async () => json(403, {}))).toEqual({ kind: 'hidden' });
    expect(await readAssessment('c2', 0, async () => json(500, {}))).toBeUndefined();
    expect(await readAssessment('c3', 0, async () => { throw new Error('offline'); })).toBeUndefined();
  });
});

describe('chipReading', () => {
  it('shows a score with its intent, and nothing for unscored, health or hidden reads', () => {
    expect(chipReading({ kind: 'ok', ...stored() } as never)).toEqual({ score: 82, intent: 'purchase' });
    expect(chipReading({ kind: 'ok', ...stored({ lead_score: null }) } as never)).toBeNull();
    expect(chipReading({ kind: 'ok', ...stored({ qualification: { route_to_staff: true } }) } as never)).toBeNull();
    expect(chipReading({ kind: 'ok', enabled: true, assessment: null })).toBeNull();
    expect(chipReading({ kind: 'hidden' })).toBeNull();
    expect(chipReading(undefined)).toBeNull();
  });
});
