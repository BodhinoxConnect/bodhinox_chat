// ============================================================
// AI pictures a member makes (GET and POST /api/ai/images). The picture goes to the media library; ai_images keeps
// what this member asked for, so the phone app finds a picture whose answer it lost.
//
// One picture at a time per member and workspace: the row is claimed (media_id NULL, unique) BEFORE the provider is
// called, so a double tap or a repeated request never pays twice. A claim older than CLAIM_MINUTES belongs to a
// process that died and is replaced.
//
// Billed as one AI message per picture, settled only once the picture is saved; every failure releases it, gives the
// claim back and removes a stored file. The prompt and the picture are never logged.
// ============================================================

import { Prisma } from '@prisma/client';
import { AuthError } from '@/lib/auth/errors';
import type { AccountRole } from '@/lib/auth/roles';
import { requireStorageRoom } from '@/lib/billing/limits';
import { withTenant } from '@/lib/db/tenant';
import { addToLibrary, decodeCursor, encodeCursor, MEDIA_LIBRARY_BUCKET, MEDIA_LIBRARY_SUBFOLDER } from '@/lib/inbox/media-library';
import { mediaObjectUrl } from '@/lib/storage/client';
import { getMedia, putMedia, removeMedia } from '@/lib/storage/server';
import { buildMediaPath, MEDIA_MAX_BYTES_BY_KIND } from '@/lib/storage/upload-media';
import { AD_IMAGE_PROMPT_MAX, canGenerateImages, GEMINI_IMAGE_MODEL, IMAGE_TIMEOUT_MS, imageError, MAX_IMAGE_BASE64, OPENAI_IMAGE_MODEL } from './ad-creative';
import { requestMeter } from './budget';
import { assertProviderCallAllowed } from './gate';
import { logAiEvent } from './log';
import { AiError, type AiConfig } from './types';

export const IMAGE_PROMPT_MAX = AD_IMAGE_PROMPT_MAX;
export const PRODUCT_NOTE_MAX = 300;
export const MEMBER_IMAGE_SIZES = ['square', 'portrait', 'wide'] as const;
export type MemberImageSize = (typeof MEMBER_IMAGE_SIZES)[number];
const PAGE_SIZE = 30;
/** Longer than any picture takes. The phone app stops looking for a lost picture after the same time. */
const CLAIM_MINUTES = 5;
/** An image generation is a large token spend; reserve generously, settle the estimate (as the ads image route). */
const IMAGE_TOKENS = 4_000;

export interface Member { accountId: string; userId: string; role: AccountRole }
export interface MemberImage { id: string; media_id: string; url: string; prompt: string; size: MemberImageSize; created_at: string }
export interface MemberImageInput { prompt: string; size: MemberImageSize; productNote: string; logoMediaId: string | null }
interface Logo { type: string; base64: string }

/** The sizes this workspace's provider can make; none when it makes no pictures. */
export const memberImageSizes = (config: AiConfig | null): readonly MemberImageSize[] =>
  config && canGenerateImages(config) ? MEMBER_IMAGE_SIZES : [];

const SHAPE: Record<MemberImageSize, { words: string; aspectRatio: string; size: string }> = {
  square: { words: 'A square', aspectRatio: '1:1', size: '1024x1024' },
  portrait: { words: 'An upright 2:3 portrait', aspectRatio: '2:3', size: '1024x1536' },
  wide: { words: 'A wide 3:2 landscape', aspectRatio: '3:2', size: '1536x1024' },
};

function imagePrompt({ prompt, size, productNote }: MemberImageInput, logo: Logo | null): string {
  return [
    `${SHAPE[size].words} picture that a business shares with its customers. No watermark.`,
    logo ? 'The attached picture is the logo of the business: show it once, small and unchanged. No other logos.' : 'No logos.',
    ...(productNote ? [`The product: ${productNote}`] : []),
    `The picture: ${prompt}`,
  ].join('\n');
}

function imageType(bytes: Uint8Array): 'image/png' | 'image/jpeg' | null {
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff ? 'image/jpeg' : null;
}

/** One picture in the asked size, with the workspace's image-capable provider. */
export async function generateMemberImage(config: AiConfig, input: MemberImageInput, logo: Logo | null = null, fetcher: typeof fetch = fetch): Promise<{ bytes: Uint8Array; type: 'image/png' | 'image/jpeg' }> {
  assertProviderCallAllowed();
  const text = imagePrompt(input, logo);
  const { aspectRatio, size } = SHAPE[input.size];
  const call = async (url: string, headers: Record<string, string>, body: unknown) => {
    const res = await fetcher(url, {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS),
    });
    if (!res.ok) throw imageError(res.status);
    return res.json();
  };
  let base64: unknown;
  if (config.provider === 'gemini') {
    const answer = (await call(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_IMAGE_MODEL}:generateContent`, { 'x-goog-api-key': config.apiKey }, {
      contents: [{ role: 'user', parts: [...(logo ? [{ inlineData: { mimeType: logo.type, data: logo.base64 } }] : []), { text }] }],
      generationConfig: { responseModalities: ['IMAGE'], imageConfig: { aspectRatio } },
    })) as { promptFeedback?: { blockReason?: string }; candidates?: { finishReason?: string; content?: { parts?: { inlineData?: { data?: unknown } }[] } }[] } | null;
    const candidate = answer?.candidates?.[0];
    base64 = candidate?.content?.parts?.find((p) => p.inlineData?.data)?.inlineData?.data;
    // Gemini answers 200 to a prompt it refuses.
    if (!base64 && (answer?.promptFeedback?.blockReason || /SAFETY|PROHIBITED|BLOCKLIST|RECITATION/.test(candidate?.finishReason ?? ''))) throw imageError(400);
  } else {
    // A JPEG stays well under the library's limit for a picture.
    const answer = (await call(`https://api.openai.com/v1/images/${logo ? 'edits' : 'generations'}`, { Authorization: `Bearer ${config.apiKey}` }, {
      model: OPENAI_IMAGE_MODEL, prompt: text, size, n: 1, output_format: 'jpeg',
      ...(logo ? { images: [{ image_url: `data:${logo.type};base64,${logo.base64}` }] } : {}),
    })) as { data?: { b64_json?: unknown }[] } | null;
    base64 = answer?.data?.[0]?.b64_json;
  }
  const bytes = typeof base64 === 'string' && base64.length <= MAX_IMAGE_BASE64 ? new Uint8Array(Buffer.from(base64, 'base64')) : new Uint8Array();
  const type = imageType(bytes);
  if (!type) throw imageError(502);
  return { bytes, type };
}

const invalid = (message: string, code: string, status = 400) => new AiError(message, { code, status });

/** The logo from this workspace's own library. */
async function readLogo(member: Member, mediaId: string): Promise<Logo> {
  const [row] = await withTenant(member, (tx) => tx.$queryRaw<{ object_key: string; content_type: string }[]>`
    SELECT object_key, content_type FROM media_objects WHERE account_id=${member.accountId}::uuid AND id=${mediaId}::uuid
      AND bucket=${MEDIA_LIBRARY_BUCKET} AND in_library AND deleted_at IS NULL`);
  if (!row) throw invalid('This logo is not in the media library.', 'not_found', 404);
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(row.content_type)) throw invalid('Use a PNG, JPEG or WebP picture as the logo.', 'logo_not_supported');
  const { object } = await getMedia(member, MEDIA_LIBRARY_BUCKET, row.object_key);
  if (!object.Body) throw new Error('Logo is empty');
  return { type: row.content_type, base64: Buffer.from(await object.Body.transformToByteArray()).toString('base64') };
}

/** Takes the member's one place for a picture. Storage without room for the largest picture the library takes refuses here, before the provider is paid. */
async function claim(member: Member, input: MemberImageInput): Promise<string> {
  const { accountId, userId } = member;
  return withTenant(member, async (tx) => {
    await requireStorageRoom(tx, accountId, MEDIA_MAX_BYTES_BY_KIND.image);
    await tx.$executeRaw`DELETE FROM ai_images WHERE account_id=${accountId}::uuid AND user_id=${userId}::uuid AND media_id IS NULL
      AND created_at < now() - ${CLAIM_MINUTES} * interval '1 minute'`;
    const [row] = await tx.$queryRaw<{ id: string }[]>`INSERT INTO ai_images(account_id,user_id,prompt,size)
      VALUES(${accountId}::uuid,${userId}::uuid,${input.prompt},${input.size})
      ON CONFLICT (account_id,user_id) WHERE media_id IS NULL DO NOTHING RETURNING id::text`;
    if (!row) throw invalid('Your last picture is still being made. Wait a minute.', 'image_in_progress', 409);
    return row.id;
  });
}

export async function makeMemberImage(member: Member, config: AiConfig, input: MemberImageInput): Promise<MemberImage> {
  const { accountId, userId } = member;
  if (!canGenerateImages(config)) throw invalid('This AI provider cannot make images.', 'image_not_supported');
  if (!memberImageSizes(config).includes(input.size)) throw invalid('This AI provider cannot make this size.', 'size_not_supported');
  const id = await claim(member, input);
  const meter = requestMeter(accountId, IMAGE_TOKENS, { conversationId: null, mode: 'draft', provider: config.provider, model: config.model, keySource: config.keySource });
  let path: string | null = null;
  let image: MemberImage;
  try {
    const logo = input.logoMediaId ? await readLogo(member, input.logoMediaId) : null;
    await meter.hooks.beforeAttempt();
    const { bytes, type } = await generateMemberImage(config, input, logo);
    const extension = type === 'image/png' ? 'png' : 'jpg';
    const target = path = buildMediaPath(accountId, `ai-image-${id}.${extension}`, Date.now(), MEDIA_LIBRARY_SUBFOLDER);
    await putMedia(member, MEDIA_LIBRARY_BUCKET, target, bytes, type);
    image = await withTenant(member, async (tx) => {
      const media = await addToLibrary(tx, accountId, target, `AI image.${extension}`, member);
      const [row] = await tx.$queryRaw<{ created_at: Date }[]>`UPDATE ai_images SET media_id=${media.id}::uuid, created_at=now()
        WHERE account_id=${accountId}::uuid AND user_id=${userId}::uuid AND id=${id}::uuid AND media_id IS NULL RETURNING created_at`;
      if (!row) throw new Error('Image claim is gone');
      return { id, media_id: media.id, url: media.url, prompt: input.prompt, size: input.size, created_at: row.created_at.toISOString() };
    });
  } catch (error) {
    // Nothing is left behind and nothing is charged, so the app may say that this picture was not made.
    const failed = error instanceof AiError || error instanceof AuthError ? error : imageError(502);
    await meter.finish(failed);
    if (path) await removeMedia(member, MEDIA_LIBRARY_BUCKET, path).catch((removal: unknown) =>
      logAiEvent({ feature: 'member_image', reason: 'file_remove_failed', accountId, error: removal }));
    await withTenant(member, (tx) => tx.$executeRaw`DELETE FROM ai_images
      WHERE account_id=${accountId}::uuid AND user_id=${userId}::uuid AND id=${id}::uuid AND media_id IS NULL`).catch(() => undefined);
    logAiEvent({ feature: 'member_image', reason: failed.code, accountId, provider: config.provider, error });
    throw failed;
  }
  meter.hooks.afterAttempt(null, { promptChars: input.prompt.length + input.productNote.length, outputChars: IMAGE_TOKENS * 4 });
  await meter.finish();
  return image;
}

/** The member's own finished pictures that are still in the library, newest first. */
export async function listMemberImages(member: Member, rawCursor: string | null): Promise<{ images: MemberImage[]; next_cursor: string | null }> {
  const cursor = rawCursor ? decodeCursor(rawCursor) : null;
  if (rawCursor && !cursor) throw invalid('Invalid cursor', 'invalid_cursor');
  const rows = await withTenant(member, (tx) => tx.$queryRaw<(Omit<MemberImage, 'url'> & { object_key: string })[]>`
    SELECT i.id::text, i.media_id::text, i.prompt, i.size, m.object_key,
      to_char(i.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at
    FROM ai_images i JOIN media_objects m ON m.account_id=i.account_id AND m.id=i.media_id AND m.in_library AND m.deleted_at IS NULL
    WHERE i.account_id=${member.accountId}::uuid AND i.user_id=${member.userId}::uuid
      ${cursor ? Prisma.sql`AND (i.created_at, i.id) < (${cursor.createdAt}::timestamptz, ${cursor.id}::uuid)` : Prisma.empty}
    ORDER BY i.created_at DESC, i.id DESC LIMIT ${PAGE_SIZE + 1}`);
  const images = rows.slice(0, PAGE_SIZE).map(({ object_key, ...row }) => ({ ...row, url: mediaObjectUrl(MEDIA_LIBRARY_BUCKET, object_key) }));
  const last = images.at(-1);
  return { images, next_cursor: rows.length > PAGE_SIZE && last ? encodeCursor(last.created_at, last.id) : null };
}
