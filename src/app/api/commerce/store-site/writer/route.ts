// POST /api/commerce/store-site/writer { idea: string (10 to 600 characters) } (admins, the role that edits the store).
//   200 { writing: StoreWriting }: a theme and texts for the store builder's open DRAFT. It never saves or publishes. The prompt holds only
//   that text. Uses the workspace's AI provider and is billed as one AI message per request (the plan's AI message and token limits are
//   checked before the model is called; the workspace's own monthly cap is for the assistant, not for writers: budget.ts). Input and output are never logged.
//   400 { code: 'invalid' }; 400 { code: 'ai_not_configured' }; 402 a plan without the online store; 402/429 limits; 422 unusable model output.

import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { loadAiConfig } from '@/lib/ai/config';
import { requestMeter, ROUTE_GENERATION_TOKENS } from '@/lib/ai/budget';
import { parseStoreIdea, writeStore } from '@/lib/ai/store-writer';
import { AiError } from '@/lib/ai/types';
import { tenantOf } from '@/lib/audience/http';
import { requireFeature } from '@/lib/billing/entitlements';
import { withTenant } from '@/lib/db/tenant';
import { getT } from '@/lib/i18n/translate';
import { readBody } from '@/lib/commerce/marketing-http';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

const t = getT('Api');

export async function POST(request: Request) {
  try {
    const ctx = await requireRole('admin');
    const { db, accountId, userId } = ctx;
    const userLimit = await checkRateLimit(`ai-store-writer:${userId}`, RATE_LIMITS.aiDraft);
    if (!userLimit.success) return rateLimitResponse(userLimit);
    const accountLimit = await checkRateLimit(`ai-draft-acct:${accountId}`, RATE_LIMITS.aiDraftAccount);
    if (!accountLimit.success) return rateLimitResponse(accountLimit);

    const idea = parseStoreIdea(await readBody(request));
    if (!idea) return NextResponse.json({ error: t('aiAssist.storeWriterInvalid'), code: 'invalid' }, { status: 400 });

    await withTenant(tenantOf(ctx), (tx) => requireFeature(tx, accountId, 'storefront'));

    const config = await loadAiConfig(db, accountId, { requireActive: false }).catch(() => {
      throw new AiError(t('ai.storedKeyUndecryptable'), { code: 'key_decrypt_failed', status: 400 });
    });
    if (!config) return NextResponse.json({ error: t('ai.noAgentConfigured'), code: 'ai_not_configured' }, { status: 400 });

    // One AI message per request (a corrective retry included), held before the first model call and settled once.
    const meter = requestMeter(accountId, ROUTE_GENERATION_TOKENS, { memberId: userId, conversationId: null, mode: 'draft', provider: config.provider, model: config.model, keySource: config.keySource });
    const writing = await writeStore({ config, idea, hooks: meter.hooks }).catch(async (error: unknown) => {
      await meter.finish(error);
      throw error;
    });
    await meter.finish();
    return NextResponse.json({ writing }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (err) {
    if (err instanceof AiError) return NextResponse.json({ error: err.message, code: err.code }, { status: err.status });
    return toErrorResponse(err);
  }
}
