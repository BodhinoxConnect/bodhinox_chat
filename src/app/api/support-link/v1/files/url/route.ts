// POST /api/support-link/v1/files/url - the SOP app asks for one support file (support-link/v1, signed).
//   Body { attachment_id, account_id, conversation_id }: 200 { url, expires_at } (a 5-minute presigned GET,
//   fetched by the SOP server, never shown to a browser) for a file attached to a message of that
//   conversation in that workspace. A draft, another conversation's or another workspace's file: 404
//   not_found. 401 bad_signature / stale; 413; 422 invalid; 503 link_disabled / storage_unavailable.

import { NextResponse } from 'next/server';
import { supportFileUrl } from '@/lib/support/link/changes';
import { LINK_NO_STORE, linkErrorResponse, verifiedBody } from '@/lib/support/link/http';

export const runtime = 'nodejs';

export async function POST(request: Request) {
  try {
    const { value } = await verifiedBody(request);
    return NextResponse.json(await supportFileUrl(value), { headers: LINK_NO_STORE });
  } catch (error) {
    return linkErrorResponse('files_url', error);
  }
}
