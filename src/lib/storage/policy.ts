import { ForbiddenError } from '@/lib/auth/errors';
import type { AccountRole } from '@/lib/auth/roles';
export interface MediaContext { accountId: string; userId?: string; role?: AccountRole }
const buckets = new Set(['chat-media', 'flow-media', 'avatars']);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export function authorizeObject(bucket: string, path: string, context: MediaContext, mode: 'read' | 'write'): void {
  if (!buckets.has(bucket) || !uuid.test(context.accountId)) throw new Error('Invalid media resource');
  if (!path || path.length > 1024 || path.includes('%') || path.includes('\\') || path.split('/').some(p => !p || p === '.' || p === '..') || /[\x00-\x1f]/.test(path)) throw new Error('Invalid object path');
  if (bucket === 'avatars') {
    const owner = path.split('/')[0];
    if (!uuid.test(owner) || (mode === 'write' && owner !== context.userId)) throw new ForbiddenError('Avatar access denied');
  } else if (!path.startsWith(`account-${context.accountId}/`)) throw new ForbiddenError('Media belongs to another workspace');
  if (mode === 'write' && bucket !== 'avatars' && context.role === 'viewer') throw new ForbiddenError('Viewer cannot upload media');
}
export function storageKey(bucket: string, path: string, context: MediaContext): string {
  authorizeObject(bucket, path, context, 'read');
  return `${context.accountId}/${bucket}/${path}`;
}
/** The shop's own font (backlog 297). Only shop-font.ts, which checks the bytes, stores one; media-library.ts keeps the generic routes out of the folder. */
export const SHOP_FONT_TYPE = 'font/woff2';
export const SHOP_FONT_FOLDER = 'shop-fonts';
export const shopFontPath = (accountId: string, sha256: string): string => `account-${accountId}/${SHOP_FONT_FOLDER}/${sha256}.woff2`;
const shopFont = /^account-[0-9a-f-]{36}\/shop-fonts\/[0-9a-f]{64}\.woff2$/;
/** `path`: a font is allowed only in its own folder, and nothing else is there. */
export function validateUpload(bucket: string, contentType: string, size: number, path = ''): void {
  const type = contentType.split(';')[0].trim().toLowerCase();
  if (bucket === 'chat-media' && type === SHOP_FONT_TYPE && shopFont.test(path)) {
    if (!Number.isSafeInteger(size) || size <= 0 || size > 1024 * 1024) throw new Error('Media exceeds the permitted size');
    return;
  }
  const media = /^(image\/(png|jpeg|webp|gif)|audio\/(mpeg|mp4|ogg|wav|webm|aac|opus)|video\/(mp4|webm|3gpp)|application\/(pdf|vnd\.openxmlformats-officedocument\.(wordprocessingml\.document|spreadsheetml\.sheet|presentationml\.presentation)|msword|vnd\.ms-excel|vnd\.ms-powerpoint)|text\/plain)$/;
  const avatar = /^image\/(png|jpeg|webp|gif)$/;
  if (!buckets.has(bucket) || !(bucket === 'avatars' ? avatar : media).test(type)) throw new Error('Unsupported media type');
  const ceiling = bucket === 'avatars' || type.startsWith('image/') ? 5 * 1024 * 1024 : 16 * 1024 * 1024;
  if (!Number.isSafeInteger(size) || size <= 0 || size > ceiling) throw new Error('Media exceeds the permitted size');
}

/**
 * Khaga Support files (plan §3): a logical bucket of its own, deliberately NOT in `buckets` above, so
 * the generic media routes (/api/media/*) can neither read nor write it. Objects live under the
 * workspace prefix (`<account id>/support-files/account-<id>/support/...`), so deleteWorkspaceObjects
 * removes them with the workspace. Only src/lib/support/attachments.ts stores and reads them.
 */
export const SUPPORT_FILES_BUCKET = 'support-files';
/** The object path of a member's draft upload: account-<id>/support/drafts/<user id>/<attachment id>. */
export function supportDraftPath(accountId: string, userId: string, attachmentId: string): string {
  if (![accountId, userId, attachmentId].every((v) => uuid.test(v))) throw new Error('Invalid support object identity');
  return `account-${accountId}/support/drafts/${userId.toLowerCase()}/${attachmentId.toLowerCase()}`;
}
/** The storage key of a support object path, refused unless it is under the workspace's support prefix. */
export function supportStorageKey(accountId: string, path: string): string {
  if (!uuid.test(accountId) || !path.startsWith(`account-${accountId}/support/`) || path.length > 300
    || path.split('/').some((p) => !p || p === '.' || p === '..') || /[%\\\x00-\x1f]/.test(path)) throw new Error('Invalid support object path');
  return `${accountId}/${SUPPORT_FILES_BUCKET}/${path}`;
}

/**
 * Files of Instagram posts (v3.3-d): a logical bucket of its own, deliberately NOT in `buckets` above, so the generic media
 * routes can neither read nor write it. Objects live under the workspace prefix, so deleteWorkspaceObjects removes them with
 * the workspace. Keys come from the ids only. Only src/lib/instagram/post-media.ts stores and links them.
 */
export const INSTAGRAM_POSTS_BUCKET = 'instagram-posts';
/** The object path of one file (instagram_scheduled_post_media.object_key and media_objects.object_key). */
export function instagramPostObjectPath(accountId: string, mediaId: string): string {
  if (!uuid.test(accountId) || !uuid.test(mediaId)) throw new Error('Invalid post file identity');
  return `account-${accountId.toLowerCase()}/posts/${mediaId.toLowerCase()}`;
}
/** The storage key of one file. */
export function instagramPostStorageKey(accountId: string, mediaId: string): string {
  return `${accountId.toLowerCase()}/${INSTAGRAM_POSTS_BUCKET}/${instagramPostObjectPath(accountId, mediaId)}`;
}

/**
 * Call recordings (v2.0-e): customer audio, a logical bucket of its own, deliberately NOT in `buckets` above, so
 * the generic media routes can neither read nor write it and no signed URL is ever made for it. Objects live under
 * the workspace prefix, so deleteWorkspaceObjects removes them with the workspace. Keys come from the ids only.
 * Only src/lib/calls/recordings.ts stores and reads them.
 */
export const CALL_RECORDINGS_BUCKET = 'call-recordings';
const MAX_RECORDING_CHUNK_INDEX = 1499;
function callRecordingPrefix(accountId: string, recordingId: string): string {
  if (!uuid.test(accountId) || !uuid.test(recordingId)) throw new Error('Invalid recording identity');
  return `${accountId}/${CALL_RECORDINGS_BUCKET}/account-${accountId}/rec/${recordingId.toLowerCase()}`;
}
/** The storage key of a finished recording. */
export function callRecordingKey(accountId: string, recordingId: string): string {
  return `${callRecordingPrefix(accountId, recordingId)}/audio`;
}
/** The storage key of one uploaded chunk. */
export function callRecordingChunkKey(accountId: string, recordingId: string, index: number): string {
  const prefix = callRecordingPrefix(accountId, recordingId);
  if (!Number.isInteger(index) || index < 0 || index > MAX_RECORDING_CHUNK_INDEX) throw new Error('Invalid recording chunk');
  return `${prefix}/chunks/${String(index).padStart(5, '0')}`;
}
