// GET /api/ai/translations?conversation= (v3.4-c): every member, viewers included; 404 while AI_AUTO_TRANSLATE_ENABLED is off.
//   The automatic translations of a chat the caller can see (newest 500) and the chat's setting:
//   200 { translations: [{ message_id, status: 'pending' | 'ready', language, text }], auto_translate, active, language, can_change }.
//   A failed message, or one in the team language already, is not in it. Phone numbers are masked for a member who sees masked numbers.
//   400 for an id that is not a UUID; 404 for a chat that does not exist or is not theirs. Read-only; no provider call.

import { NextResponse } from 'next/server';

import { autoTranslateEnabled } from '@/lib/ai/auto-translate-flag';
import { readChatTranslations } from '@/lib/ai/auto-translate';
import { NO_STORE, UUID } from '@/lib/ai/assist/http';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { can } from '@/lib/auth/permissions';
import { hasMinRole } from '@/lib/auth/roles';
import { withTenant } from '@/lib/db/tenant';

const answer = (status: number, body: Record<string, unknown>) => NextResponse.json(body, { status, headers: NO_STORE });

export async function GET(request: Request) {
  if (!autoTranslateEnabled()) return answer(404, { error: 'not_found' });
  try {
    const ctx = await requireRole('viewer');
    const conversationId = new URL(request.url).searchParams.get('conversation') ?? '';
    if (!UUID.test(conversationId)) return answer(400, { error: 'invalid_request' });
    const member = { accountId: ctx.accountId, userId: ctx.userId, role: ctx.role };
    const view = await withTenant(member, async (tx) => {
      const chat = await readChatTranslations(tx, member, conversationId);
      return chat && { ...chat, can_change: hasMinRole(ctx.role, 'agent') && await can(tx, member, 'ai.assist') };
    });
    return view ? answer(200, view) : answer(404, { error: 'not_found' });
  } catch (error) {
    return toErrorResponse(error);
  }
}
