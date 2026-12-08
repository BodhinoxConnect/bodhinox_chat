// Khaga Support test cases (testing-team tickets spec §4.3): checks a Quality Hub test case id against the
// caller's own bug notes before it is stamped on them. The drafts are read inside withTenant as the
// signed-in member (ids that are not theirs refuse the whole check); the lookup in the support app runs
// outside any transaction and sends only the test id. The check is a read: nothing is written here.

import { withTenant } from '@/lib/db/tenant';
import { commonModules, qualityHubModules } from './quality-hub';
import { lookupTestCase, type TestCaseInfo } from './link/test-cases';
import { SupportError, tenant, type SupportCtx } from './support';

export type TestCaseStatus = 'ok' | 'unknown' | 'wrong_module' | 'mixed' | 'not_allowed' | 'unavailable';

/** What is stamped on a bug note's annotation (test_case) and shown in the Send box. */
export interface VerifiedTestCase { id: string; title: string; module: { id: string; title: string } }

export interface TestCaseCheck { status: TestCaseStatus; testCase?: VerifiedTestCase; pageModules?: string[] }

const isBug = (details: unknown): boolean => {
  const kind = (details as { report?: { kind?: unknown } } | null)?.report?.kind;
  return kind === undefined || kind === null || kind === 'bug';
};

/**
 * Checks `id` for the caller's drafts `draftIds`: the bug notes among them must share at least one
 * Quality Hub module and the test case must exist in one of those modules. Throws SupportError('invalid')
 * when a draft id is not the caller's own.
 */
export async function checkTestCase(ctx: SupportCtx, id: string, draftIds: string[],
  lookup: (id: string) => ReturnType<typeof lookupTestCase> = lookupTestCase): Promise<TestCaseCheck> {
  if (!draftIds.length) return { status: 'not_allowed' };
  const rows = await withTenant(tenant(ctx), (tx) => tx.$queryRaw<{ path: string; details: unknown }[]>`SELECT path, details
    FROM support_drafts WHERE account_id = ${ctx.accountId}::uuid AND user_id = ${ctx.userId}::uuid AND id = ANY(${draftIds}::uuid[])`);
  if (rows.length !== draftIds.length) throw new SupportError('invalid');
  const bugs = rows.filter((r) => isBug(r.details));
  if (!bugs.length) return { status: 'not_allowed' };
  const paths = bugs.map((r) => r.path);
  const pageModules: string[] = commonModules(paths);
  // Notes on pages with different modules cannot share one test case.
  if (!pageModules.length && new Set(paths.map((p) => qualityHubModules(p).join(','))).size > 1) return { status: 'mixed' };
  const found = await lookup(id);
  if (found.state !== 'found') return { status: found.state };
  const testCase = verified(found.testCase);
  return pageModules.includes(testCase.module.id) ? { status: 'ok', testCase, pageModules } : { status: 'wrong_module', testCase, pageModules };
}

const verified = (t: TestCaseInfo): VerifiedTestCase => ({ id: t.id, title: t.title, module: { id: t.module.id, title: t.module.title } });

/** The send routes' answer to a check that is not ok: the error code (nothing is stored). */
export const TEST_CASE_REFUSAL: Record<Exclude<TestCaseStatus, 'ok'>, 'test_case_unknown' | 'test_case_module' | 'test_case_mixed' | 'invalid' | 'test_case_unavailable'> = {
  unknown: 'test_case_unknown',
  wrong_module: 'test_case_module',
  mixed: 'test_case_mixed',
  not_allowed: 'invalid',
  unavailable: 'test_case_unavailable',
};

/** Runs the check for a send and returns the verified test case, or throws the refusal (400, or 503 when unavailable). */
export async function verifyTestCaseForSend(ctx: SupportCtx, id: string, draftIds: string[]): Promise<VerifiedTestCase> {
  const result = await checkTestCase(ctx, id, draftIds);
  if (result.status === 'ok' && result.testCase) return result.testCase;
  throw new SupportError(TEST_CASE_REFUSAL[result.status as Exclude<TestCaseStatus, 'ok'>]);
}
