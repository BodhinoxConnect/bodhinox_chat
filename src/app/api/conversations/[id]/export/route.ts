// GET /api/conversations/{id}/export — the conversation's messages as a CSV
// download (agent and above; the latest 10,000). Phone numbers in the text are
// masked for a member whose numbers are masked. Another workspace's id, or a
// conversation the member cannot see, is 404. Nothing from a message is logged.
// v3.0-f, while CHAT_EXPORT_V2_ENABLED is on: ?format=csv|xlsx|txt and ?from=&to= (local days, both optional), calls as
// lines, and an audit row. 400 invalid_request; 409 too_large above 10,000 messages (ask through POST .../exports).
// Off: every parameter is ignored and the answer is the CSV above.

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { withTenant } from '@/lib/db/tenant';
import { ChatExportError, exportConversationV2 } from '@/lib/inbox/chat-export';
import { chatExportV2Enabled } from '@/lib/inbox/chat-export-switch';
import { ConversationActionError, exportConversation } from '@/lib/inbox/conversation-actions';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';

type Context = { params: Promise<{ id: string }> };
const NO_STORE = { 'Cache-Control': 'private, no-store' };

export async function GET(request: Request, context: Context) {
  try {
    const ctx = await requireRole('agent');
    const { id } = await context.params;
    const limit = await checkRateLimit(`conversationExport:${ctx.userId}`, { limit: 20, windowMs: 60_000 });
    if (!limit.success) return rateLimitResponse(limit);
    const tenant = tenantOf(ctx);
    if (chatExportV2Enabled()) {
      const query = new URL(request.url).searchParams;
      const { bytes, fileName, contentType } = await withTenant(tenant, (tx) => exportConversationV2(tx, tenant, id, {
        format: query.get('format') ?? 'csv', from: query.get('from'), to: query.get('to'),
      }));
      return new NextResponse(Uint8Array.from(bytes), {
        headers: {
          ...NO_STORE,
          'Content-Type': contentType,
          'Content-Disposition': `attachment; filename="${fileName}"`,
          'X-Content-Type-Options': 'nosniff',
        },
      });
    }
    const { csv, fileName } = await withTenant(tenant, (tx) => exportConversation(tx, tenant, id));
    return new NextResponse(csv, {
      headers: {
        ...NO_STORE,
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${fileName}"`,
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (error) {
    if (error instanceof ConversationActionError || error instanceof ChatExportError)
      return NextResponse.json({ error: error.code }, { status: error.status, headers: NO_STORE });
    return toErrorResponse(error);
  }
}
