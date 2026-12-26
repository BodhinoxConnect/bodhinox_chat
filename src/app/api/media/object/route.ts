import { readBoundedBody } from '@/lib/api/bounded-body';
import { areaRole } from '@/lib/auth/custom-roles';
import { ForbiddenError } from '@/lib/auth/errors';
import { hasMinRole } from '@/lib/auth/roles';
import type { Area } from '@/lib/auth/route-areas';
import { PlanLimitError } from '@/lib/billing/entitlements';
import { requireSession, assertMutation } from '@/lib/auth/session';
import { withTenant } from '@/lib/db/tenant';
import { assertDirectObjectChange, MediaLibraryError } from '@/lib/inbox/media-library';
import { singleRange } from '@/lib/media/byte-range';
import { authorizeObject } from '@/lib/storage/policy';
import { getMedia, getMediaRange, putMedia, removeMedia } from '@/lib/storage/server';
export const runtime = 'nodejs';
function failure(error: unknown) {
  const status = error && typeof error === 'object' && 'status' in error ? Number(error.status) : 400;
  const message = error instanceof PlanLimitError || error instanceof MediaLibraryError ? error.message : error instanceof Error && /Missing required configuration/.test(error.message) ? 'Media storage is not configured' : error instanceof Error && /not found/.test(error.message) ? 'Media not found' : 'Media request was rejected';
  return Response.json({ error: { message, ...(error instanceof MediaLibraryError ? { code: error.code } : {}) } }, { status: message.includes('not configured') ? 503 : status, headers: { 'Cache-Control': 'no-store' } });
}
type Context = Awaited<ReturnType<typeof requireSession>>;
/** The areas whose screens upload into each bucket. */
const UPLOAD_AREAS: Record<string, readonly Area[]> = { 'chat-media': ['chats', 'templates'], 'flow-media': ['automation', 'campaigns', 'chats'] };
/**
 * v3.2-a: this address serves files of several areas. A custom role reads chat files at its chats level (none: no file a
 * message carries), and uploads with Use in an area that uploads there, never as an admin over other members' files.
 */
function forBucket(context: Context, bucket: string, mode: 'read' | 'write'): Context {
  const areas = Object.hasOwn(UPLOAD_AREAS, bucket) ? UPLOAD_AREAS[bucket] : null;
  if (!context.customRole || !areas) return context;
  if (mode === 'read') return { ...context, role: areaRole(context, 'chats') ?? 'viewer' };
  const may = areas.some((area) => { const role = areaRole(context, area); return !!role && hasMinRole(role, 'agent'); });
  return { ...context, role: may ? 'agent' : 'viewer' };
}
// Library items, mirrored inbound customer media, retained or referenced objects and other members'
// files keep the media library's rules here too (see assertDirectObjectChange).
async function guardChange(context: Context, bucket: string, key: string, mode: 'write' | 'delete') {
  authorizeObject(bucket, key, context, 'write');
  // A member's own avatar folder is already the only one they can write (authorizeObject).
  if (bucket === 'avatars') return;
  await withTenant(context, (tx) => assertDirectObjectChange(tx, context.accountId, bucket, key, { userId: context.userId, role: context.role }, mode));
}
export async function GET(request: Request) {
  try {
    const context = await requireSession(request); const url = new URL(request.url);
    // Customers' own files, also when their message is gone.
    if (!areaRole(context, 'chats') && /\/inbound\//.test(url.searchParams.get('key') || '')) throw new Error('Media not found');
    const bucket = url.searchParams.get('bucket') || ''; const key = url.searchParams.get('key') || '';
    const reader = forBucket(context, bucket, 'read');
    const headers = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox" };
    // A player seeks with one range at a time (Safari often needs it to play at all); any other Range header gets the whole file.
    const range = singleRange(request.headers.get('range'));
    if (range) {
      const { contentType, size, part } = await getMediaRange(reader, bucket, key, range);
      if (!part) return new Response(null, { status: 416, headers: { ...headers, 'Content-Range': `bytes */${size}` } });
      return new Response(part.body, { status: 206, headers: { ...headers, 'Content-Type': contentType, 'Accept-Ranges': 'bytes', 'Content-Range': part.contentRange, 'Content-Length': String(part.length) } });
    }
    const { object, contentType } = await getMedia(reader, bucket, key);
    if (!object.Body) return Response.json({ error: { message: 'Media not found' } }, { status: 404 });
    return new Response(object.Body.transformToWebStream() as ReadableStream<Uint8Array>, { headers: { 'Content-Type': contentType, ...headers } });
  } catch (error) { return failure(error); }
}
export async function POST(request: Request) {
  try {
    const session = await requireSession(request); await assertMutation(request, session);
    if (Number(request.headers.get('content-length') || 0) > 17 * 1024 * 1024) return Response.json({ error: { message: 'Upload too large' } }, { status: 413 });
    if (!session.customRole && session.role === 'viewer') throw new ForbiddenError('Uploads require an agent role');
    const bytes = await readBoundedBody(request, 17 * 1024 * 1024);
    const form = await new Response(bytes, { headers: { 'Content-Type': request.headers.get('Content-Type') || '' } }).formData(); const file = form.get('file');
    if (!(file instanceof File) || file.size > 16 * 1024 * 1024) throw new Error('Invalid upload');
    const context = forBucket(session, String(form.get('bucket')), 'write');
    if (context.role === 'viewer') throw new ForbiddenError('Uploads require an agent role');
    // inbound/ holds mirrored customer media, which the storage limit does not count; library/ belongs to /api/media/library.
    await guardChange(context, String(form.get('bucket')), String(form.get('key')), 'write');
    await putMedia(context, String(form.get('bucket')), String(form.get('key')), new Uint8Array(await file.arrayBuffer()), file.type, form.get('upsert') === 'true');
    return Response.json({ data: { path: String(form.get('key')) } }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) { return failure(error); }
}
export async function DELETE(request: Request) {
  try {
    const session = await requireSession(request); await assertMutation(request, session);
    const body = JSON.parse(new TextDecoder().decode(await readBoundedBody(request, 32 * 1024)));
    if (typeof body.bucket !== 'string' || !Array.isArray(body.paths) || body.paths.length > 50 || body.paths.some((p: unknown) => typeof p !== 'string')) throw new Error('Invalid delete request');
    const context = forBucket(session, body.bucket, 'write');
    // Every path is checked before any is removed, so a refused path never leaves a partial delete behind.
    for (const path of body.paths) await guardChange(context, body.bucket, path, 'delete');
    for (const path of body.paths) await removeMedia(context, body.bucket, path);
    return Response.json({ data: { removed: body.paths.length } });
  } catch (error) { return failure(error); }
}
