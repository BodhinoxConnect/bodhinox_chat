'use client';

// A picture for an ad: from the device, or made by the workspace's AI. Both end up in the ad account's image library
// (POST /api/meta-ads/images and /api/meta-ads/ai). A refusal is thrown as an Error whose message is its code.

import { authFetch } from '@/lib/auth/client';
import type { AdImageShape } from '@/lib/ai/ad-creative';

export interface UploadedImage { hash: string; url: string | null; preview: string }

/** What Meta takes: JPEG or PNG up to 8 MB. */
export const isAdPicture = (file: File) => /^image\/(jpeg|png)$/.test(file.type) && file.size <= 8 * 1024 * 1024;

export async function uploadAdImage(adAccountId: string, file: File): Promise<UploadedImage> {
  const form = new FormData();
  form.set('file', file);
  form.set('adAccountId', adAccountId);
  const res = await authFetch('/api/meta-ads/images', { method: 'POST', body: form });
  const body = (await res.json().catch(() => ({}))) as { hash?: string; url?: string | null; error?: string };
  if (!res.ok || !body.hash) throw new Error(body.error ?? 'generic');
  return { hash: body.hash, url: body.url ?? null, preview: URL.createObjectURL(file) };
}

/** Spends one AI message. */
export async function makeAdImage(adAccountId: string, prompt: string, shape: AdImageShape): Promise<UploadedImage> {
  const res = await authFetch('/api/meta-ads/ai', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'image', adAccountId, shape, prompt }),
  });
  const body = (await res.json().catch(() => ({}))) as { hash?: string; url?: string | null; preview?: string; error?: string };
  if (!res.ok || !body.hash || !body.preview) throw new Error(body.error ?? 'generic');
  return { hash: body.hash, url: body.url ?? null, preview: body.preview };
}
