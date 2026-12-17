// PATCH  /api/ai/assist/rewrite/prompts/:id { label, instruction } — changes a saved Polish prompt.
//   200 { prompt }; 400 { code: 'invalid' }; 404 (also for another workspace's id).
// DELETE /api/ai/assist/rewrite/prompts/:id — 200 { success }; 404.
// Admins and owners with 'ai.settings', rate limited, audited without the text. 404 while
// AI_REWRITE_ENABLED is off. Session and CSRF are enforced by the proxy.

import { NextResponse } from 'next/server';
import { toErrorResponse } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { withTenant } from '@/lib/db/tenant';
import { NO_STORE, UUID } from '@/lib/ai/assist/http';
import { deleteRewritePrompt, updateRewritePrompt } from '@/lib/ai/assist/rewrite-prompts';
import { promptError, rewriteAdmin } from '@/lib/ai/assist/rewrite-prompts-http';
import { parsePromptInput } from '@/lib/ai/assist/rewrite-rules';

type Params = { params: Promise<{ id: string }> };

export async function PATCH(request: Request, { params }: Params) {
  try {
    const caller = await rewriteAdmin({ write: true });
    if ('response' in caller) return caller.response;
    const { ctx } = caller;
    const { id } = await params;
    if (!UUID.test(id)) return promptError('not_found');
    const input = parsePromptInput(await request.json().catch(() => null));
    if (!input) return promptError('invalid');
    const prompt = await withTenant(tenantOf(ctx), (tx) => updateRewritePrompt(tx, { accountId: ctx.accountId, userId: ctx.userId }, id, input));
    return prompt ? NextResponse.json({ prompt }, { headers: NO_STORE }) : promptError('not_found');
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function DELETE(_request: Request, { params }: Params) {
  try {
    const caller = await rewriteAdmin({ write: true });
    if ('response' in caller) return caller.response;
    const { ctx } = caller;
    const { id } = await params;
    if (!UUID.test(id)) return promptError('not_found');
    const deleted = await withTenant(tenantOf(ctx), (tx) => deleteRewritePrompt(tx, { accountId: ctx.accountId, userId: ctx.userId }, id));
    return deleted ? NextResponse.json({ success: true }, { headers: NO_STORE }) : promptError('not_found');
  } catch (error) {
    return toErrorResponse(error);
  }
}
