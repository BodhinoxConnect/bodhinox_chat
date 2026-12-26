// GET /api/inbox/search/records?q= (A03, 195) — people, private notes and tickets for the inbox search, asked beside
//   GET /api/inbox/search so that neither waits for the other. Any member who reads chats (viewer+), 30 a minute each.
//   200 { people, notes, tickets }, at most 5 each, newest first; every hit has the conversation_id of a chat the caller may
//   see. The fields are in src/lib/inbox/record-search.ts. tickets is empty while customer tickets are off.
//   A member with masked numbers finds people by name only and gets no email or username. Numbers in notes and ticket subjects
//   are masked for them and not searched; a query with more than 4 digits finds only the ticket with that number.
// 400 invalid_request (q without a letter or digit, or over 200 characters); 404 not_found while INBOX_FIND_TOOLS_ENABLED is
//   off; 429 rate limited; 503 timeout (5 seconds). Customer content and the query are never logged.

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { isStatementTimeout } from '@/lib/db/statement-timeout';
import { withTenant } from '@/lib/db/tenant';
import { findToolsEnabled } from '@/lib/inbox/find-tools';
import { MAX_MESSAGE_SEARCH_LENGTH, normalizeMessageSearch } from '@/lib/inbox/message-search';
import { searchInboxRecords } from '@/lib/inbox/record-search';
import { INBOX_SEARCH_RATE_LIMIT } from '@/lib/inbox/search';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';

const PRIVATE = { 'Cache-Control': 'private, no-store' };
const refuse = (code: string, status: number) => NextResponse.json({ error: code, code }, { status, headers: PRIVATE });

export async function GET(request: Request) {
  if (!findToolsEnabled()) return refuse('not_found', 404);
  try {
    const ctx = await requireRole('viewer');
    const limit = await checkRateLimit(`inbox-record-search:${ctx.userId}`, INBOX_SEARCH_RATE_LIMIT);
    if (!limit.success) return rateLimitResponse(limit);
    const raw = new URL(request.url).searchParams.get('q')?.trim() ?? '';
    const query = raw.length > MAX_MESSAGE_SEARCH_LENGTH ? null : normalizeMessageSearch(raw);
    if (!query) return refuse('invalid_request', 400);
    return NextResponse.json(await withTenant(tenantOf(ctx), (tx) => searchInboxRecords(tx, ctx, query)), { headers: PRIVATE });
  } catch (error) {
    if (isStatementTimeout(error)) return refuse('timeout', 503);
    return toErrorResponse(error);
  }
}
