// GET /api/platform/ai/reindex?model=<embedding model> (super_admin: permission 'ai_settings'; 404 for
//   everyone else) - 200 { workspaces }: how many workspaces hold knowledge vectors another model made,
//   i.e. how many saving this embedding model re-indexes. A count only; 400 invalid for a bad model.

import { NextResponse } from 'next/server';
import { platformErrorResponse, requirePlatformAdmin } from '@/lib/platform/auth';
import { embeddingReindexCount } from '@/lib/platform/ai';

const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/;

export async function GET(request: Request) {
  try {
    await requirePlatformAdmin(request, { permission: 'ai_settings' });
    const model = new URL(request.url).searchParams.get('model')?.trim() ?? '';
    if (!MODEL.test(model)) return NextResponse.json({ error: 'invalid', code: 'invalid' }, { status: 400 });
    return NextResponse.json({ workspaces: await embeddingReindexCount(model) }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return platformErrorResponse(error);
  }
}
