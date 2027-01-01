// Written ads (AD_WRITTEN_ADS_ENABLED, backlog 61): the texts Khaga wrote are kept to open, use or delete later, and a photo of the
// shop's own product can be the ad's picture. Admins only, as writing them.
//
// The AI is paid once per press of the button: claimWritten stores the row before the AI is asked, under an id the browser made for
// that press. The same request sent again gets the stored texts, or still_writing while the first one runs. Listing, opening, using
// and deleting never ask the AI. A row holds no picture and no ad account: a picture is uploaded with the login of the ad account
// that is open at that moment (uploadImageForAd). Nothing here is logged but error names.

import { Prisma } from '@prisma/client';
import { AD_IMAGE_SHAPES, type AdCopyKind, type AdCopyVariant, type AdImageShape } from '@/lib/ai/ad-creative';
import { hasMinRole } from '@/lib/auth/roles';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { encodePostPicture, PostMediaError } from '@/lib/instagram/post-media';
import { getMedia, isMissingObject } from '@/lib/storage/server';
import { MetaAdsError, type MetaAdsActor } from './connection';
import { uploadImageForAd } from './create';

/** More are written but not kept until some are deleted: nothing is removed by itself. */
export const MAX_WRITTEN = 200;
/** A photo in the shop can be this big; the ad gets a smaller JPEG of it. */
const MAX_PHOTO_BYTES = 16 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface WrittenDto {
  id: string; kind: AdCopyKind; shape: AdImageShape; about: string; people: string; linkUrl: string;
  /** Its product has a photo in the workspace's own media. */
  productPhoto: boolean;
  /** Who asked; null when the member is gone. */
  byName: string | null;
  createdAt: string;
}
export type WrittenFull = WrittenDto & { variants: AdCopyVariant[];
  /** Written while the list was full: only there to answer the same request again. */
  unlisted?: true };
export interface WrittenInput { requestId: string; kind: AdCopyKind; shape: AdImageShape; about: string; people: string; linkUrl: string; productId: string | null }

interface Row {
  id: string; kind: AdCopyKind; shape: AdImageShape; about: string; people: string; link_url: string; product_photo: boolean;
  by_name: string | null; created_at: Date; listed: boolean; variants: AdCopyVariant[] | null;
}
const dto = (r: Row): WrittenDto => ({ id: r.id, kind: r.kind, shape: r.shape, about: r.about, people: r.people, linkUrl: r.link_url,
  productPhoto: r.product_photo, byName: r.by_name, createdAt: r.created_at.toISOString() });
const full = (r: Row): WrittenFull => ({ ...dto(r), variants: r.variants!, ...(r.listed ? {} : { unlisted: true as const }) });

/** The product's first photo that is in the workspace's own media; a photo that is only a web address does not count. */
const ownPhoto = Prisma.sql`FROM shop_product_images i JOIN media_objects m ON m.account_id=i.account_id AND m.id=i.media_id AND m.deleted_at IS NULL
  WHERE i.account_id=w.account_id AND i.product_id=w.product_id AND m.content_type LIKE 'image/%'`;
const columns = Prisma.sql`w.id::text AS id, w.kind, w.shape, w.about, w.people, w.link_url, EXISTS (SELECT 1 ${ownPhoto}) AS product_photo,
  (SELECT COALESCE(NULLIF(btrim(p.full_name), ''), p.email) FROM account_memberships am JOIN profiles p ON p.user_id=am.user_id
    WHERE am.account_id=w.account_id AND am.user_id=w.created_by LIMIT 1) AS by_name, w.created_at, w.listed`;

function requireAdmin(actor: MetaAdsActor): void {
  if (!hasMinRole(actor.role, 'admin')) throw new MetaAdsError('forbidden');
}
const read = <T>(actor: MetaAdsActor, work: Parameters<typeof withTenant<T>>[1]) =>
  withTenant({ accountId: actor.accountId, userId: actor.userId, role: actor.role }, work);
const worker = <T>(actor: MetaAdsActor, work: Parameters<typeof withTenant<T>>[1]) =>
  withTenant({ accountId: actor.accountId, userId: actor.userId, role: 'owner' }, work, getWorkerPrisma());

const short = (value: unknown, max: number) => (typeof value === 'string' ? [...value.trim().replace(/\u0000/g, '')].slice(0, max).join('') : '');

/** What the browser sends beside the brief, or null when it must be refused. */
export function parseWrittenInput(body: Record<string, unknown>, kind: AdCopyKind): WrittenInput | null {
  const { requestId, productId = null, shape = 'square' } = body;
  if (typeof requestId !== 'string' || !UUID.test(requestId)) return null;
  if (productId !== null && (typeof productId !== 'string' || !UUID.test(productId))) return null;
  if (!AD_IMAGE_SHAPES.includes(shape as AdImageShape)) return null;
  const link = typeof body.linkUrl === 'string' ? body.linkUrl.trim() : '';
  // PostgreSQL cannot store it, and no address has one.
  if (link.includes('\u0000')) return null;
  // Only filled back into Add ad, which checks it again: one that is no web address is not kept.
  const linkUrl = link.length <= 2048 && /^https?:\/\//i.test(link) && URL.canParse(link) ? link : '';
  return { requestId, kind, shape: shape as AdImageShape, about: short(body.about, 300), people: short(body.people, 200), linkUrl, productId };
}

/**
 * Before the AI is asked. 'claimed': ask it, then finishWritten or dropClaim. Otherwise the texts this request already got. With a
 * full list the row is there too, but not listed, and goes after a day. Throws change_pending while the same request is still being written (for at most ten minutes).
 */
export async function claimWritten(actor: MetaAdsActor, input: WrittenInput): Promise<'claimed' | WrittenFull> {
  requireAdmin(actor);
  return worker(actor, async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`ad-written:${actor.accountId}`}))`;
    // What a killed process left behind, and what was written while the list was full.
    await tx.$executeRaw`DELETE FROM meta_ad_written WHERE account_id=${actor.accountId}::uuid
      AND ((variants IS NULL AND created_at < now() - interval '10 minutes') OR (NOT listed AND created_at < now() - interval '1 day'))`;
    const [earlier] = await tx.$queryRaw<Row[]>`SELECT ${columns}, w.variants FROM meta_ad_written w
      WHERE w.account_id=${actor.accountId}::uuid AND w.request_id=${input.requestId}::uuid`;
    if (earlier) {
      if (!earlier.variants) throw new MetaAdsError('change_pending');
      return full(earlier);
    }
    const [{ n }] = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM meta_ad_written WHERE account_id=${actor.accountId}::uuid AND listed`;
    await tx.$executeRaw`INSERT INTO meta_ad_written(account_id, request_id, kind, shape, about, people, link_url, product_id, created_by, listed)
      VALUES(${actor.accountId}::uuid, ${input.requestId}::uuid, ${input.kind}, ${input.shape}, ${input.about}, ${input.people}, ${input.linkUrl},
        (SELECT p.id FROM shop_products p WHERE p.account_id=${actor.accountId}::uuid AND p.id=${input.productId}::uuid), ${actor.userId}::uuid, ${n < MAX_WRITTEN})`;
    return 'claimed';
  });
}

/** Keeps what the AI wrote. Never throws: the texts are paid for and go to the screen in any case (then null: not kept). */
export async function finishWritten(actor: MetaAdsActor, input: WrittenInput, about: string, variants: AdCopyVariant[]): Promise<WrittenFull | null> {
  try {
    return await worker(actor, async (tx) => {
      await tx.$executeRaw`UPDATE meta_ad_written SET variants=${JSON.stringify(variants)}::jsonb, about=${short(about, 300)}
        WHERE account_id=${actor.accountId}::uuid AND request_id=${input.requestId}::uuid AND variants IS NULL`;
      const [row] = await tx.$queryRaw<Row[]>`SELECT ${columns}, w.variants FROM meta_ad_written w
        WHERE w.account_id=${actor.accountId}::uuid AND w.request_id=${input.requestId}::uuid AND w.variants IS NOT NULL`;
      return row ? full(row) : null;
    });
  } catch (error) {
    console.error('[meta-ads] written ads not kept', error instanceof Error ? error.name : 'unknown');
    await dropClaim(actor, input.requestId);
    return null;
  }
}

/** Nothing was written: the same request may be sent again at once. Never throws. */
export async function dropClaim(actor: MetaAdsActor, requestId: string): Promise<void> {
  await worker(actor, (tx) => tx.$executeRaw`DELETE FROM meta_ad_written
    WHERE account_id=${actor.accountId}::uuid AND request_id=${requestId}::uuid AND variants IS NULL`)
    .catch((error) => console.error('[meta-ads] written ads claim not removed', error instanceof Error ? error.name : 'unknown'));
}

/** Newest first, without the texts. */
export async function listWritten(actor: MetaAdsActor): Promise<WrittenDto[]> {
  requireAdmin(actor);
  return read(actor, async (tx) => (await tx.$queryRaw<Row[]>`SELECT ${columns} FROM meta_ad_written w
    WHERE w.account_id=${actor.accountId}::uuid AND w.variants IS NOT NULL AND w.listed ORDER BY w.created_at DESC, w.id LIMIT ${MAX_WRITTEN}`).map(dto));
}

export async function openWritten(actor: MetaAdsActor, id: string): Promise<WrittenFull> {
  requireAdmin(actor);
  if (!UUID.test(id)) throw new MetaAdsError('invalid_request');
  const [row] = await read(actor, (tx) => tx.$queryRaw<Row[]>`SELECT ${columns}, w.variants FROM meta_ad_written w
    WHERE w.account_id=${actor.accountId}::uuid AND w.id=${id}::uuid AND w.variants IS NOT NULL AND w.listed`);
  if (!row) throw new MetaAdsError('not_found');
  return full(row);
}

/** The texts only: an ad made from them stays. */
export async function deleteWritten(actor: MetaAdsActor, id: string): Promise<void> {
  requireAdmin(actor);
  if (!UUID.test(id)) throw new MetaAdsError('invalid_request');
  await worker(actor, async (tx) => {
    const removed = await tx.$executeRaw`DELETE FROM meta_ad_written WHERE account_id=${actor.accountId}::uuid AND id=${id}::uuid AND variants IS NOT NULL`;
    if (!removed) throw new MetaAdsError('not_found');
    await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
      VALUES(${actor.accountId}::uuid,${actor.userId}::uuid,'meta_ads.written_delete',${id},'{}'::jsonb)`;
  });
}

/**
 * The product's own photo as the ad's picture: read from our storage, made a JPEG without location or other data, and sent to the
 * library of `adAccountId` with the login that holds it. Null when there is no photo an ad can use. Costs no AI.
 */
export async function addProductPhoto(actor: MetaAdsActor, id: string, adAccountId: string): Promise<{ hash: string; url: string | null; preview: string } | null> {
  requireAdmin(actor);
  if (!UUID.test(id)) throw new MetaAdsError('invalid_request');
  const [row] = await read(actor, (tx) => tx.$queryRaw<{ bucket: string | null; object_key: string | null; bytes: bigint | null }[]>`
    SELECT photo.bucket, photo.object_key, photo.byte_size AS bytes FROM meta_ad_written w
    LEFT JOIN LATERAL (SELECT m.bucket, m.object_key, m.byte_size ${ownPhoto} ORDER BY i.position LIMIT 1) photo ON true
    WHERE w.account_id=${actor.accountId}::uuid AND w.id=${id}::uuid AND w.variants IS NOT NULL`);
  if (!row) throw new MetaAdsError('not_found');
  if (!row.bucket || !row.object_key || Number(row.bytes) > MAX_PHOTO_BYTES) return null;
  let picture: Uint8Array;
  try {
    const { object } = await getMedia({ accountId: actor.accountId, userId: actor.userId, role: actor.role }, row.bucket, row.object_key);
    const bytes = await object.Body?.transformToByteArray();
    if (!bytes?.length) return null;
    picture = (await encodePostPicture(bytes)).bytes;
  } catch (error) {
    if (error instanceof PostMediaError || isMissingObject(error)) return null;
    throw error;
  }
  const uploaded = await uploadImageForAd(actor, adAccountId, Buffer.from(picture), 'product.jpg');
  return { ...uploaded, preview: `data:image/jpeg;base64,${Buffer.from(picture).toString('base64')}` };
}
