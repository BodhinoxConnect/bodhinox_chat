// POST /api/meta-ads/ai — admin, CSRF. AI help for the Create ad dialog.
//   { action: 'copy', kind, brief, language?, tone? } -> 200 { variants: [{ primaryText, headline, description }] }
//     With AD_WRITTEN_ADS_ENABLED also { pageUrl? } (a public web page to write from; then the brief may be empty) and
//     { requestId?, about?, people?, linkUrl?, shape?, productId? }: the texts are kept (src/lib/meta-ads/written.ts) and the answer
//     has written (null: not kept). The same requestId again answers the same texts and asks the AI nothing. Off: both are ignored.
//     422 page_unreadable, 409 change_pending (that request is still being written).
//   { action: 'image', adAccountId, prompt, shape? } -> 200 { hash, url, preview } — the image is made by
//     the workspace's AI provider (Gemini or OpenAI) and uploaded to the ad account's image library.
//     tone: direct | warm | urgent. shape: square (default) | portrait (3:4) | tall (9:16).
// Suggestions only: nothing is created until the admin submits the ad. Each request is billed as one AI
// message. 503 meta_ads_not_enabled / manage_not_enabled, 400 invalid_request / ai_not_configured /
// image_not_supported, 403, 422 image_refused, 429, 502. The brief, prompt and output are never logged.

import { NextResponse } from 'next/server';
import { requireRole } from '@/lib/auth/account';
import { assertMutation, requireSession } from '@/lib/auth/session';
import { loadAiConfig } from '@/lib/ai/config';
import { requestMeter, ROUTE_GENERATION_TOKENS } from '@/lib/ai/budget';
import { AD_BRIEF_MAX, AD_IMAGE_PROMPT_MAX, AD_IMAGE_SHAPES, AD_TONES, canGenerateImages, generateAdImage, pictureSubject, suggestAdCopy, type AdCopyKind, type AdCopyVariant, type AdImageShape, type AdTone } from '@/lib/ai/ad-creative';
import { promptTokenBound } from '@/lib/ai/feature-budgets';
import { AiMemberLimitError } from '@/lib/ai/member-limits';
import { AiError } from '@/lib/ai/types';
import { loadPageText } from '@/lib/inbox/link-preview';
import { adWrittenAdsEnabled, metaAdsConfig, metaAdsManageEnabled } from '@/lib/meta-ads/config';
import { isAdImage, uploadImageForAd } from '@/lib/meta-ads/create';
import { actorOf, metaAdsErrorResponse, metaAdsRouteError, notEnabledResponse, NO_STORE, requireMetaAdsPlan } from '@/lib/meta-ads/http';
import { claimWritten, dropClaim, finishWritten, MAX_WRITTEN, parseWrittenInput, type WrittenFull } from '@/lib/meta-ads/written';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

export const runtime = 'nodejs';
const KINDS: readonly AdCopyKind[] = ['whatsapp', 'instagram_direct', 'lead_form', 'website', 'messenger'];
/** An image generation is a large token spend; reserve generously, settle the estimate. */
const IMAGE_TOKENS = 4_000;

/** The texts, and the kept ad; or why it is not in the list. */
const withWritten = (variants: AdCopyVariant[], written: WrittenFull | null, about: string) => (written && !written.unlisted
  ? { variants, written } : { variants, written: null, about, ...(written ? { full: MAX_WRITTEN } : {}) });

export async function POST(request: Request) {
  try {
    if (!metaAdsConfig()) return notEnabledResponse();
    if (!metaAdsManageEnabled()) return metaAdsErrorResponse('manage_not_enabled');
    const session = await requireSession(request);
    await assertMutation(request, session);
    await requireMetaAdsPlan(session);
    const { db, accountId, userId } = await requireRole('admin');
    const userLimit = await checkRateLimit(`ai-ads:${userId}`, RATE_LIMITS.aiDraft);
    if (!userLimit.success) return rateLimitResponse(userLimit);
    const accountLimit = await checkRateLimit(`ai-draft-acct:${accountId}`, RATE_LIMITS.aiDraftAccount);
    if (!accountLimit.success) return rateLimitResponse(accountLimit);

    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const action = body?.action;
    if (action !== 'copy' && action !== 'image') return metaAdsErrorResponse('invalid_request');
    const config = await loadAiConfig(db, accountId, { requireActive: false }).catch(() => null);
    if (!config) return NextResponse.json({ error: 'ai_not_configured' }, { status: 400, headers: NO_STORE });

    if (action === 'copy') {
      const kind = body?.kind as AdCopyKind;
      const brief = typeof body?.brief === 'string' ? body.brief.trim() : '';
      const language = typeof body?.language === 'string' && /^[A-Za-z ()-]{2,40}$/.test(body.language) ? body.language : null;
      const tone = body?.tone as AdTone | undefined;
      const pageUrl = adWrittenAdsEnabled() && typeof body?.pageUrl === 'string' ? body.pageUrl.trim() : '';
      if (!KINDS.includes(kind) || (!brief && !pageUrl) || pageUrl.length > 2048 || brief.length > AD_BRIEF_MAX || (tone !== undefined && !AD_TONES.includes(tone))) return metaAdsErrorResponse('invalid_request');
      const keep = adWrittenAdsEnabled() && body?.requestId !== undefined ? parseWrittenInput(body, kind) : undefined;
      if (keep === null) return metaAdsErrorResponse('invalid_request');
      const actor = actorOf(session);
      const claim = keep ? await claimWritten(actor, keep) : 'claimed';
      if (typeof claim === 'object') return NextResponse.json(withWritten(claim.variants, claim, claim.about), { headers: NO_STORE });
      try {
        // Before anything is held or spent.
        const page = pageUrl ? await loadPageText(pageUrl) : undefined;
        if (page === null) {
          if (keep) await dropClaim(actor, keep.requestId);
          return NextResponse.json({ error: 'page_unreadable' }, { status: 422, headers: NO_STORE });
        }
        // Two attempts read the page.
        const tokens = ROUTE_GENERATION_TOKENS + (page ? 2 * promptTokenBound(page.text) : 0);
        const meter = requestMeter(accountId, tokens, { memberId: userId, conversationId: null, mode: 'draft', provider: config.provider, model: config.model, keySource: config.keySource });
        const variants = await suggestAdCopy({ config, kind, brief, language, tone, ...(page ? { page: page.text } : {}), hooks: meter.hooks }).catch(async (error: unknown) => {
          await meter.finish(error);
          throw error;
        });
        await meter.finish();
        if (!keep) return NextResponse.json({ variants }, { headers: NO_STORE });
        const about = keep.about || page?.title || '';
        return NextResponse.json(withWritten(variants, await finishWritten(actor, keep, about, variants), about), { headers: NO_STORE });
      } catch (error) {
        if (keep) await dropClaim(actor, keep.requestId);
        throw error;
      }
    }

    const adAccountId = typeof body?.adAccountId === 'string' ? body.adAccountId : '';
    const prompt = typeof body?.prompt === 'string' ? body.prompt.trim() : '';
    const shape = body?.shape as AdImageShape | undefined;
    if (!/^\d{1,32}$/.test(adAccountId) || !prompt || prompt.length > AD_IMAGE_PROMPT_MAX || (shape !== undefined && !AD_IMAGE_SHAPES.includes(shape))) return metaAdsErrorResponse('invalid_request');
    if (!canGenerateImages(config)) return NextResponse.json({ error: 'image_not_supported' }, { status: 400, headers: NO_STORE });
    const meter = requestMeter(accountId, IMAGE_TOKENS, { memberId: userId, conversationId: null, mode: 'draft', provider: config.provider, model: config.model, keySource: config.keySource });
    let bytes: Uint8Array;
    try {
      await meter.hooks.beforeAttempt();
      // What a kept ad is for can be the title of a web page, and its headline was written from that page.
      bytes = await generateAdImage(config, adWrittenAdsEnabled() ? pictureSubject(prompt) : prompt, undefined, shape);
      meter.hooks.afterAttempt(null, { promptChars: prompt.length, outputChars: IMAGE_TOKENS * 4 });
      await meter.finish();
    } catch (error) {
      await meter.finish(error);
      throw error;
    }
    if (!isAdImage(bytes)) return NextResponse.json({ error: 'image_failed' }, { status: 502, headers: NO_STORE });
    const uploaded = await uploadImageForAd(actorOf(session), adAccountId, Buffer.from(bytes), 'ai-image.png');
    const mime = bytes[0] === 0xff ? 'image/jpeg' : 'image/png';
    return NextResponse.json({ ...uploaded, preview: `data:${mime};base64,${Buffer.from(bytes).toString('base64')}` }, { headers: NO_STORE });
  } catch (error) {
    if (error instanceof AiError) return NextResponse.json({ error: error.code }, { status: error.status, headers: NO_STORE });
    // The ad screens show a code in the member's language, not a server text.
    if (error instanceof AiMemberLimitError) return NextResponse.json({ error: 'member_limit' }, { status: 402, headers: NO_STORE });
    return metaAdsRouteError(error);
  }
}
