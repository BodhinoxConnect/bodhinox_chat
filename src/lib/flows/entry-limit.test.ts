import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// A05: the entry limit (121) as it is stored, and what happens when the count fails.
const h = vi.hoisted(() => ({ tenant: vi.fn() }));
vi.mock('@/lib/db/tenant', () => ({ withTenant: h.tenant }));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({}) }));

import { entryLimitAllows, flowEntryLimit, insertRun, type AdminClient, type NewFlowRun } from './engine/run';
import { FLOW_ENTRY_LIMIT_MAX_HOURS, resolveFallbackPolicy, validEntryLimit } from './fallback';
import { DEFAULT_FALLBACK_POLICY } from './types';
import { validateFlowForActivation } from './validate';
import { definitionHash, type EffectiveFlow } from './versions';

const flow = (over: Record<string, unknown> = {}) => ({ id: 'f', status: 'active', version_id: 'v1', fallback_policy: { entry_limit: 24 }, ...over }) as unknown as EffectiveFlow;
const RUN: NewFlowRun = { flow_id: 'f', account_id: 'a', user_id: 'u', contact_id: 'c', conversation_id: 'cv', status: 'active', current_node_key: 'start', vars: {}, flow_version_id: 'v1' };

beforeEach(() => { h.tenant.mockReset(); vi.stubEnv('FLOW_ENTRY_LIMIT_ENABLED', 'true'); });
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

it('keeps "once ever" and 1 hour to 365 days, and drops anything else', () => {
  for (const limit of ['once_ever', 1, 24, FLOW_ENTRY_LIMIT_MAX_HOURS] as const) {
    expect(validEntryLimit(limit)).toBe(true);
    expect(resolveFallbackPolicy({ entry_limit: limit }).entry_limit).toBe(limit);
  }
  for (const wrong of [0, -1, 1.5, 8761, Number.NaN, '24', 'never', true, null, {}, undefined]) {
    expect(validEntryLimit(wrong)).toBe(false);
    expect('entry_limit' in resolveFallbackPolicy({ entry_limit: wrong })).toBe(false);
  }
});

it('a flow without a limit keeps its version hash; a limit changes it', () => {
  const def = (fallback_policy: unknown) => definitionHash({ trigger_type: 'keyword', trigger_config: {}, entry_node_id: 'start', fallback_policy, nodes: [] });
  expect(def(resolveFallbackPolicy(DEFAULT_FALLBACK_POLICY))).toBe(def(DEFAULT_FALLBACK_POLICY));
  expect(def({ ...DEFAULT_FALLBACK_POLICY, entry_limit: 24 })).not.toBe(def(DEFAULT_FALLBACK_POLICY));
});

it('refuses a wrong limit when a flow goes live', () => {
  const issues = (entry_limit: unknown) => validateFlowForActivation({ name: 'F', trigger_type: 'manual', trigger_config: {}, entry_node_id: 'start',
    fallback_policy: { entry_limit } }, [{ node_key: 'start', node_type: 'start', config: { next_node_key: 'end' } }, { node_key: 'end', node_type: 'end', config: {} }] as never)
    .filter((i) => i.field === 'fallback_policy.entry_limit');
  expect(issues(0)).toEqual([expect.objectContaining({ severity: 'error', scope: 'flow', message: expect.stringContaining('365') })]);
  expect([issues('once_ever'), issues(24), issues(undefined)]).toEqual([[], [], []]);
});

it('holds only for a published version and while the switch is on', () => {
  expect(flowEntryLimit(flow())).toBe(24);
  expect(flowEntryLimit(flow({ version_id: undefined }))).toBeUndefined();
  expect(flowEntryLimit(flow({ fallback_policy: {} }))).toBeUndefined();
  vi.stubEnv('FLOW_ENTRY_LIMIT_ENABLED', '');
  expect(flowEntryLimit(flow())).toBeUndefined();
});

it('lets nobody in when the count fails, logs ids only, and asks nothing without a limit', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  h.tenant.mockRejectedValue(new Error('customer text'));
  expect(await entryLimitAllows('a', flow(), 'c')).toBe(false);
  expect(log.mock.calls).toEqual([['[flows] entry limit lookup failed', { accountId: 'a', flowId: 'f' }]]);
  const written = await insertRun({} as AdminClient, RUN, 24);
  expect([written.data, written.held, JSON.stringify(written.error)]).toEqual([null, undefined, expect.not.stringContaining('customer text')]);
  h.tenant.mockClear();
  expect(await entryLimitAllows('a', flow({ fallback_policy: {} }), 'c')).toBe(true);
  expect(h.tenant).not.toHaveBeenCalled();
});

it('without a limit writes the run exactly as before', async () => {
  const insert = vi.fn(() => ({ select: () => ({ maybeSingle: async () => ({ data: { id: 'r' }, error: null }) }) }));
  expect(await insertRun({ from: () => ({ insert }) } as unknown as AdminClient, RUN)).toEqual({ data: { id: 'r' }, error: null });
  expect(insert).toHaveBeenCalledWith(RUN);
  expect(h.tenant).not.toHaveBeenCalled();
});
