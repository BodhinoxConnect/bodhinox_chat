// GET /api/inbox/search?q=&whatsapp_config_id=&instagram_account_id=&status=&assignee=&from=&to=&cursor=&limit=
//   Any member who can read conversations (viewer+), rate limited per user.
//   q: 1..200 chars after trimming. status: open|pending|closed. assignee: me|unassigned|<user uuid>.
//   from/to: ISO 8601 datetimes, from inclusive, to exclusive. limit: 1..50 (default 20).
//   200 { results: [{ message_id, conversation_id, snippet, created_at, contact_name }], next_cursor, mode }
//   conversation_id (A01): only that chat, newest hit first; the first page adds total (at most 1000) and total_capped.
//     404 not_found while INBOX_CHAT_TOOLS_ENABLED is off, or for a chat the caller may not see.
//   snippet marks matches with U+E000 … U+E001 (src/lib/inbox/search-snippet.ts); render it as text.
//   contact_name falls back to the contact's number, masked for members whose numbers are masked.
//   400 bad input; 429 rate limited; 503 the search took too long.
// Customer content and the query are never logged.

import { NextResponse } from 'next/server';

import { requireRole } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { withTenant } from '@/lib/db/tenant';
import { getT } from '@/lib/i18n/translate';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';
import { chatToolsEnabled } from '@/lib/inbox/chat-tools-flag';
import { LabelError, labelErrorResponse } from '@/lib/inbox/labels';
import {
  INBOX_SEARCH_RATE_LIMIT,
  InboxSearchError,
  parseInboxSearchParams,
  searchInboxMessages,
} from '@/lib/inbox/search';

const t = getT('Api.inboxSearch');

function isStatementTimeout(error: unknown): boolean {
  const e = error as { code?: unknown; meta?: { code?: unknown }; message?: unknown };
  return e?.code === '57014' || e?.meta?.code === '57014'
    || (typeof e?.message === 'string' && e.message.includes('statement timeout'));
}

export async function GET(request: Request) {
  try {
    const ctx = await requireRole('viewer');
    const url = new URL(request.url);
    const limit = await checkRateLimit(`inbox-search:${ctx.userId}`, INBOX_SEARCH_RATE_LIMIT);
    if (!limit.success) return rateLimitResponse(limit);
    // Off: never answered with a search over every chat.
    if (url.searchParams.has('conversation_id') && !chatToolsEnabled()) throw new LabelError('not_found', 404);
    const input = parseInboxSearchParams(url.searchParams, ctx.userId);
    const result = await withTenant(tenantOf(ctx), (tx) =>
      searchInboxMessages(tx, { accountId: ctx.accountId, userId: ctx.userId, role: ctx.role }, input));
    return NextResponse.json(result, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (error instanceof InboxSearchError) return NextResponse.json({ error: error.message }, { status: 400 });
    if (isStatementTimeout(error)) return NextResponse.json({ error: t('timeout') }, { status: 503 });
    return labelErrorResponse(error);
  }
}
