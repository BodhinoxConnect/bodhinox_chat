// GET  /api/ai/assist/rewrite/prompts (admins and owners, 'ai.settings') — the workspace's saved Polish
//   prompts: 200 { prompts: [{ id, position, label, instruction }], limit }.
// POST /api/ai/assist/rewrite/prompts { label (1-40 characters), instruction (1-300) } — adds one (rate
//   limited, audited without its text). 201 { prompt }; 400 { code: 'invalid' }; 409 { code: 'limit' }
//   at ten, { code: 'conflict' } when another save took the same place.
// 404 while AI_REWRITE_ENABLED is off. Session and CSRF are enforced by the proxy.

import { NextResponse } from 'next/server';
import { toErrorResponse } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { withTenant } from '@/lib/db/tenant';
import { NO_STORE } from '@/lib/ai/assist/http';
import { createRewritePrompt, listRewritePrompts } from '@/lib/ai/assist/rewrite-prompts';
import { promptError, rewriteAdmin } from '@/lib/ai/assist/rewrite-prompts-http';
import { parsePromptInput, REWRITE_PROMPT_LIMIT } from '@/lib/ai/assist/rewrite-rules';

export async function GET() {
  try {
    const caller = await rewriteAdmin({ write: false });
    if ('response' in caller) return caller.response;
    const { ctx } = caller;
    const prompts = await withTenant(tenantOf(ctx), (tx) => listRewritePrompts(tx, ctx.accountId));
    return NextResponse.json({ prompts, limit: REWRITE_PROMPT_LIMIT }, { headers: NO_STORE });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const caller = await rewriteAdmin({ write: true });
    if ('response' in caller) return caller.response;
    const { ctx } = caller;
    const input = parsePromptInput(await request.json().catch(() => null));
    if (!input) return promptError('invalid');
    const result = await withTenant(tenantOf(ctx), (tx) => createRewritePrompt(tx, { accountId: ctx.accountId, userId: ctx.userId }, input));
    return result.ok ? NextResponse.json({ prompt: result.prompt }, { status: 201, headers: NO_STORE }) : promptError(result.code);
  } catch (error) {
    return toErrorResponse(error);
  }
}
