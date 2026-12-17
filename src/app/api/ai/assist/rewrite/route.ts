// GET  /api/ai/assist/rewrite (agents and above, 'ai.assist') — what Polish offers this member now:
//   200 { ok, reason, dictation, brand_tone, prompts: [{ id, label }] }. No provider call.
// POST /api/ai/assist/rewrite (agents and above, 'ai.assist', rate limited)
//   { conversationId, action, text (1-2000 characters), promptId (with action 'custom' only) } — the
//   member's draft rewritten. 200 { ok: true, text, guardFlags } or 200 { ok: false, reason }
//   (AiFallback.<reason>); 404 when the conversation or the saved prompt is not the caller's; 400 bad input.
// Behind AI_REWRITE_ENABLED (off: ok false, 'deployment_off') and the workspace switch.
// Nothing is sent or stored; the member checks the text in the composer and presses Send.
// Session and CSRF are enforced by the proxy.

import { NextResponse } from 'next/server';
import { toErrorResponse } from '@/lib/auth/account';
import { assistCaller, failureResponse, invalidRequest, NO_STORE, UUID } from '@/lib/ai/assist/http';
import { rewriteAvailability, rewriteDraft } from '@/lib/ai/assist/rewrite';
import { aiRewriteEnabled } from '@/lib/ai/assist/rewrite-flag';
import { REWRITE_ACTIONS, REWRITE_MAX_CHARS, type RewriteAction } from '@/lib/ai/assist/rewrite-rules';

export async function GET() {
  try {
    const caller = await assistCaller({ rateLimited: false });
    if ('response' in caller) return caller.response;
    const { ctx } = caller;
    return NextResponse.json(await rewriteAvailability({ accountId: ctx.accountId, userId: ctx.userId, role: ctx.role }), { headers: NO_STORE });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const caller = await assistCaller({ rateLimited: true });
    if ('response' in caller) return caller.response;
    if (!aiRewriteEnabled()) return NextResponse.json({ ok: false, reason: 'deployment_off' }, { headers: NO_STORE });
    const { ctx } = caller;
    const body = await request.json().catch(() => null);
    const conversationId = typeof body?.conversationId === 'string' ? body.conversationId : '';
    const action = body?.action as RewriteAction;
    const text = typeof body?.text === 'string' ? body.text.trim() : '';
    const promptId = typeof body?.promptId === 'string' ? body.promptId : undefined;
    if (!UUID.test(conversationId) || !REWRITE_ACTIONS.includes(action) || !text || text.length > REWRITE_MAX_CHARS
      || (action === 'custom' && !UUID.test(promptId ?? ''))) return invalidRequest();
    const result = await rewriteDraft({ accountId: ctx.accountId, userId: ctx.userId, role: ctx.role }, conversationId, action, text,
      action === 'custom' ? promptId : undefined);
    if (!result.ok) return failureResponse(result);
    return NextResponse.json(result, { headers: NO_STORE });
  } catch (error) {
    return toErrorResponse(error);
  }
}
