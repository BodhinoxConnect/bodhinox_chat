// The caller's own starred and recently used templates for the inbox picker (A02, 232; agents and above).
// GET: 200 { starred: string[], recent: string[] }, template ids, newest first. Ids may name templates the picker does not
//   list (another number, no longer approved): show only those it lists, and the first 5 of `recent`.
// PUT { template_id, starred: boolean } or, after a successful send, { template_id, used: true }: 200 with the same body;
//   400 invalid; 404 no such template for this member; 429 above PREFERENCE_WRITE_LIMIT.
// 404 { error: 'not_found' } while INBOX_COMPOSER_TOOLS_ENABLED is off. Session and CSRF are enforced by the proxy.

import { NextResponse } from 'next/server';
import { z } from 'zod';

import { NO_STORE } from '@/lib/ai/assist/http';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { composerToolsEnabled } from '@/lib/inbox/composer-tools';
import { PREFERENCE_WRITE_LIMIT } from '@/lib/inbox/saved-filters-store';
import { readTemplateState, saveTemplateState } from '@/lib/inbox/template-state';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';

const templateId = z.string().uuid().transform((id) => id.toLowerCase());
const bodySchema = z.union([
  z.object({ template_id: templateId, starred: z.boolean() }).strict(),
  z.object({ template_id: templateId, used: z.literal(true) }).strict(),
]);
const notFound = () => NextResponse.json({ error: 'not_found' }, { status: 404, headers: NO_STORE });

export async function GET() {
  if (!composerToolsEnabled()) return notFound();
  try {
    const { accountId, userId, role } = await requireRole('agent');
    return NextResponse.json(await readTemplateState({ accountId, userId, role }), { headers: NO_STORE });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function PUT(request: Request) {
  if (!composerToolsEnabled()) return notFound();
  try {
    const { accountId, userId, role } = await requireRole('agent');
    const limit = await checkRateLimit(`templates:state:${userId}`, PREFERENCE_WRITE_LIMIT);
    if (!limit.success) return rateLimitResponse(limit);
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: 'invalid' }, { status: 400, headers: NO_STORE });
    const body = parsed.data;
    const change = 'used' in body ? 'used' : body.starred ? 'star' : 'unstar';
    if (!(await saveTemplateState({ accountId, userId, role }, body.template_id, change))) return notFound();
    return NextResponse.json(body, { headers: NO_STORE });
  } catch (error) {
    return toErrorResponse(error);
  }
}
