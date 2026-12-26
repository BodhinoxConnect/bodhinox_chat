// AI pictures for the signed-in member (agent and above, 'ai.assist'), behind AI_MEMBER_IMAGES_ENABLED.
// Off: 404 { code: 'ai_images_disabled' }.
//
// GET  ?cursor=  200 { images: [{ id, media_id, url, prompt, size, created_at }], next_cursor, sizes }
//   The member's own pictures, newest first; `sizes` is what the workspace's provider can make (maybe none).
// POST { prompt (1-1000), size: 'square' | 'portrait' | 'wide', product_note? (up to 300), logo_media_id? }
//   201 { image }: made, saved in the media library and billed as one AI message. It takes up to 90 seconds and goes
//   on without the caller: after a lost answer the picture is in GET.
//   400 invalid_request, ai_not_configured, image_not_supported, size_not_supported, logo_not_supported;
//   402 plan_limit (AI messages or storage); 403; 404 not_found (the logo); 409 image_in_progress (one at a time per
//   member); 422 image_refused; 429; 502 image_failed. No refusal is billed.
// Session and CSRF are enforced by the proxy and the session. The prompt and the picture are never logged.

import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { AuthError } from '@/lib/auth/errors';
import { requirePermission } from '@/lib/auth/permissions';
import { loadAiConfig } from '@/lib/ai/config';
import { aiMemberImagesEnabled } from '@/lib/ai/member-images-flag';
import { IMAGE_PROMPT_MAX, listMemberImages, makeMemberImage, memberImageSizes, PRODUCT_NOTE_MAX, type MemberImageInput, type MemberImageSize } from '@/lib/ai/member-images';
import { AiError } from '@/lib/ai/types';
import { isMediaId } from '@/lib/inbox/media-library';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

export const runtime = 'nodejs';
const NO_STORE = { 'Cache-Control': 'private, no-store' };

const refuse = (error: string, code: string, status: number) => NextResponse.json({ error, code }, { status, headers: NO_STORE });
const off = () => refuse('AI images are switched off.', 'ai_images_disabled', 404);

async function caller() {
  const { db, accountId, userId, role } = await requireRole('agent');
  const member = { accountId, userId, role };
  await requirePermission(member, 'ai.assist');
  return { member, config: () => loadAiConfig(db, accountId).catch(() => null) };
}

function errorResponse(error: unknown): NextResponse {
  // 401 is only for the session: a client renews its sign-in after it and sends the request again.
  if (error instanceof AiError && error.code === 'invalid_key') return refuse(error.message, 'ai_not_configured', 400);
  if (error instanceof AiError || error instanceof AuthError) return refuse(error.message, error.code, error.status);
  return toErrorResponse(error);
}

function parseInput(body: Record<string, unknown> | null): MemberImageInput | null {
  const text = (value: unknown) => (typeof value === 'string' && !value.includes('\0') ? value.trim() : null);
  const prompt = text(body?.prompt);
  const productNote = text(body?.product_note ?? '');
  const logoMediaId = body?.logo_media_id ?? null;
  if (!prompt || prompt.length > IMAGE_PROMPT_MAX || productNote === null || productNote.length > PRODUCT_NOTE_MAX
    || typeof body?.size !== 'string' || (logoMediaId !== null && !isMediaId(logoMediaId))) return null;
  // An unknown size is answered as one the provider cannot make.
  return { prompt, productNote, size: body.size as MemberImageSize, logoMediaId };
}

export async function GET(request: Request) {
  if (!aiMemberImagesEnabled()) return off();
  try {
    const { member, config } = await caller();
    const page = await listMemberImages(member, new URL(request.url).searchParams.get('cursor'));
    return NextResponse.json({ ...page, sizes: memberImageSizes(await config()) }, { headers: NO_STORE });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request: Request) {
  if (!aiMemberImagesEnabled()) return off();
  try {
    const { member, config } = await caller();
    const userLimit = await checkRateLimit(`ai-image:${member.userId}`, RATE_LIMITS.aiDraft);
    if (!userLimit.success) return rateLimitResponse(userLimit);
    // The whole team shares one provider key, with the other AI writers.
    const accountLimit = await checkRateLimit(`ai-draft-acct:${member.accountId}`, RATE_LIMITS.aiDraftAccount);
    if (!accountLimit.success) return rateLimitResponse(accountLimit);
    const input = parseInput(await request.json().catch(() => null));
    if (!input) return refuse('Describe the picture in up to 1000 characters and choose a size.', 'invalid_request', 400);
    const ai = await config();
    if (!ai) return refuse('AI is not set up for this workspace.', 'ai_not_configured', 400);
    return NextResponse.json({ image: await makeMemberImage(member, ai, input) }, { status: 201, headers: NO_STORE });
  } catch (error) {
    return errorResponse(error);
  }
}
