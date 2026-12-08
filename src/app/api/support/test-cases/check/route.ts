// POST /api/support/test-cases/check - a member of an internal testing workspace (SUPPORT_TEST_CASE_ACCOUNTS;
//   Origin + CSRF; 30 checks a minute per member): { id, draftIds } (strict keys; draftIds are the caller's own
//   saved notes, 1..30) checks a Quality Hub test case id for the bug notes among them, server to server with
//   the support app (only the id leaves the app). 200 { status: ok | unknown | wrong_module | mixed |
//   not_allowed | unavailable, testCase?: { id, title, module { id, title } }, pageModules?: string[] }.
//   404 not_found in every other workspace; 400 invalid (also a draft id that is not the caller's own); 429.
//   POST so nothing sits in a URL. A read: nothing is stored.

import { NextResponse } from 'next/server';
import { testCasesEnabled } from '@/lib/support/enabled';
import { TEST_CASE_ID } from '@/lib/support/quality-hub';
import { supportMember } from '@/lib/support/routes';
import { parseIdList, SUPPORT_LIMITS } from '@/lib/support/support-input';
import { NO_STORE, SupportError, supportErrorResponse } from '@/lib/support/support';
import { checkTestCase } from '@/lib/support/test-case';

export const runtime = 'nodejs';

function parseCheck(body: unknown): { id: string; draftIds: string[] } | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  if (!Object.keys(b).every((k) => k === 'id' || k === 'draftIds')) return null;
  const draftIds = parseIdList(b.draftIds, SUPPORT_LIMITS.drafts);
  if (typeof b.id !== 'string' || !TEST_CASE_ID.test(b.id) || !draftIds?.length) return null;
  return { id: b.id, draftIds };
}

export async function POST(request: Request) {
  try {
    const ctx = await supportMember(request, { bucket: 'testCase' });
    if (!testCasesEnabled(ctx.accountId)) throw new SupportError('not_found');
    const input = parseCheck(await request.json().catch(() => null));
    if (!input) throw new SupportError('invalid');
    return NextResponse.json(await checkTestCase(ctx, input.id, input.draftIds), { headers: NO_STORE });
  } catch (error) {
    return supportErrorResponse(error);
  }
}
