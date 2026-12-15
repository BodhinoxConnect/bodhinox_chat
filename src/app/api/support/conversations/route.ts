// GET /api/support/conversations - any member: { conversations, unread }. A member sees the Khaga
//   Support threads they started; owners and admins also see their teammates' (read only).
// POST /api/support/conversations - any member (Origin + CSRF): { message (1..2000), annotations?
//   (up to 30 page notes, plan §6.2 shape), attachmentIds? (up to 5 of the member's draft files), draftIds?
//   (saved page notes, which become annotations), clientRef? (uuid), handoff? } starts a thread with Khaga,
//   who answers from the help articles before this returns. With handoff { topic: question | broken |
//   billing | idea, page? { path?, viewport? } } (page notes sent as a ticket) Khaga stays quiet and the
//   thread goes straight to the Bodhinox team: it comes back open and handed off, and ticket.created is in
//   the support-link outbox before this answers. The message and the hand-off are two transactions (each
//   message gets its own timestamp); a retried clientRef finishes a hand-off whose second step never ran.
//   201 { id, thread }; a retried clientRef returns the same thread (200). 400 invalid; 429 rate limited.
//   In an internal testing workspace (SUPPORT_TEST_CASE_ACCOUNTS) the body may carry testCaseId: it is checked
//   with the support app before anything is stored and the verified test case is stamped on the bug notes
//   (400 test_case_unknown / test_case_module / test_case_mixed / invalid, 503 test_case_unavailable; nothing
//   stored). Anywhere else the key is unknown and the body is refused (400 invalid).

import { NextResponse } from 'next/server';
import { parseMemberMessage } from '@/lib/support/support-input';
import {
  getSupportThread, handOffSupportConversation, listSupportConversations, NO_STORE, startedWithClientRef, startSupportConversation, SupportError,
  supportErrorResponse,
} from '@/lib/support/support';
import { khagaTurn, supportMember } from '@/lib/support/routes';
import { testCasesEnabled } from '@/lib/support/enabled';
import { verifyTestCaseForSend } from '@/lib/support/test-case';

export const runtime = 'nodejs';

export async function GET(request: Request) {
  try {
    const ctx = await supportMember(request);
    return NextResponse.json(await listSupportConversations(ctx), { headers: NO_STORE });
  } catch (error) {
    return supportErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await supportMember(request, { write: true });
    const input = parseMemberMessage(await request.json().catch(() => null), { allowHandoff: true, allowTestCase: testCasesEnabled(ctx.accountId) });
    if (!input) throw new SupportError('invalid');
    // Checked before the transaction (the lookup is a network call); a retried send finds its thread instead.
    const testCase = input.testCaseId && !(input.clientRef && await startedWithClientRef(ctx, input.clientRef))
      ? await verifyTestCaseForSend(ctx, input.testCaseId, input.draftIds) : null;
    const { id, duplicate, handedOff } = await startSupportConversation(ctx, input, testCase);
    if (input.handoff) {
      // Straight to the team: Khaga does not answer. Its own transaction, after the message's (finding 5 of
      // the note-flow spec: one transaction would give both messages one timestamp).
      if (!handedOff) {
        await handOffSupportConversation(ctx, id, input.handoff.topic, { ...input.handoff.page, userAgent: request.headers.get('user-agent') });
      }
    } else if (!duplicate) await khagaTurn(ctx, id);
    return NextResponse.json({ id, thread: await getSupportThread(ctx, id) }, { status: duplicate ? 200 : 201, headers: NO_STORE });
  } catch (error) {
    return supportErrorResponse(error);
  }
}
