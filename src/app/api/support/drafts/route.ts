// GET /api/support/drafts - any member: { drafts }, their own unsent page notes (private: owners and
//   admins cannot read a teammate's), and testCases: true in an internal testing workspace
//   (SUPPORT_TEST_CASE_ACCOUNTS; the key is absent everywhere else).
// POST /api/support/drafts - any member (Origin + CSRF): { path, selector, element: { tag, role?,
//   label? }, note, rect?, viewport?, screenshotId? (their own draft screenshot) } saves a page note.
//   201 { draft }; 400 invalid; 409 draft_limit (30 notes).

import { NextResponse } from 'next/server';
import { createSupportDraft, listSupportDrafts } from '@/lib/support/drafts';
import { parseDraft } from '@/lib/support/support-input';
import { NO_STORE, SupportError, supportErrorResponse } from '@/lib/support/support';
import { supportMember } from '@/lib/support/routes';
import { testCasesEnabled } from '@/lib/support/enabled';

export const runtime = 'nodejs';

export async function GET(request: Request) {
  try {
    const ctx = await supportMember(request);
    const drafts = await listSupportDrafts(ctx);
    return NextResponse.json(testCasesEnabled(ctx.accountId) ? { drafts, testCases: true } : { drafts }, { headers: NO_STORE });
  } catch (error) {
    return supportErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await supportMember(request, { write: true });
    const input = parseDraft(await request.json().catch(() => null));
    if (!input) throw new SupportError('invalid');
    return NextResponse.json({ draft: await createSupportDraft(ctx, input) }, { status: 201, headers: NO_STORE });
  } catch (error) {
    return supportErrorResponse(error);
  }
}
