// POST /api/support/conversations/[id]/messages - the thread's author (Origin + CSRF): { message
//   (1..2000), annotations?, attachmentIds?, draftIds?, clientRef? }; the drafts and files move onto the
//   message in the same transaction (400 invalid when one is not the member's own draft). While the thread is with Khaga, Khaga answers before this
//   returns; once handed off, the Bodhinox team sees it waiting. A resolved thread opens again.
//   201 { thread } (200 for a retried clientRef); 400 invalid; 404 (also a teammate's thread); 429.
//   testCaseId: as on POST /api/support/conversations (internal testing workspaces only, checked first).

import { NextResponse } from 'next/server';
import { isSupportId, parseMemberMessage } from '@/lib/support/support-input';
import { addSupportMessage, getSupportThread, NO_STORE, SupportError, supportErrorResponse } from '@/lib/support/support';
import { khagaTurn, supportMember } from '@/lib/support/routes';
import { testCasesEnabled } from '@/lib/support/enabled';
import { verifyTestCaseForSend } from '@/lib/support/test-case';

export const runtime = 'nodejs';

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const ctx = await supportMember(request, { write: true });
    if (!isSupportId(id)) throw new SupportError('not_found');
    const input = parseMemberMessage(await request.json().catch(() => null), { allowTestCase: testCasesEnabled(ctx.accountId) });
    if (!input) throw new SupportError('invalid');
    const thread = id.toLowerCase();
    const testCase = input.testCaseId ? await verifyTestCaseForSend(ctx, input.testCaseId, input.draftIds) : null;
    const { status, duplicate } = await addSupportMessage(ctx, thread, input, testCase);
    if (!duplicate && status === 'bot') await khagaTurn(ctx, thread);
    return NextResponse.json({ thread: await getSupportThread(ctx, thread) }, { status: duplicate ? 200 : 201, headers: NO_STORE });
  } catch (error) {
    return supportErrorResponse(error);
  }
}
