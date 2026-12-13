// PATCH  /api/whatsapp/numbers/[id] { display_name?: string | null, is_default?: true, dismiss_setup_checklist?: true }
//        Rename a number, make it the workspace default and/or hide its
//        finish-setup checklist (admin). Answers { number: WhatsAppNumberDto }.
// DELETE /api/whatsapp/numbers/[id] — disconnect one number (admin), in one
//        transaction. The row is kept (status 'disconnected', token cleared)
//        so conversations, campaigns and flows keep their number and nothing
//        is re-routed; reconnecting the same Phone Number ID revives it. Its
//        live flows go back to draft, campaigns scheduled or sending on it
//        (and open API campaigns) are held (not cancelled, not moved) with the
//        reason in the audit log, and if it was the default the oldest
//        remaining connected number becomes the default. Answers
//        { disconnected: true, new_default_id, new_default, no_default_left,
//        paused_flows, held_campaigns: [{ id, name, status }], message }
//        where message says, in words, what changed.
//        Before the token is cleared it unsubscribes our app from the WABA
//        when this was the workspace's last number on it, and, only with
//        { release_number: true }, deregisters the number in Meta (answer
//        field `released`). Both best effort; outcomes go in the audit row.
// Tenant scoped through withTenant; mutation origin/CSRF is enforced by the
// proxy for every /api mutation. Responses never include token columns.

import { NextResponse } from 'next/server';
import { z } from 'zod';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { withTenant } from '@/lib/db/tenant';
import { getT } from '@/lib/i18n/translate';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { DISPLAY_NAME_MAX, disconnectAndReport, dismissSetupChecklist, disconnectResponse, renameNumber, toNumberDto } from '@/lib/whatsapp/number-admin';
import { listNumbers, NoNumberError, setDefaultNumber } from '@/lib/whatsapp/numbers';

const t = getT('whatsappNumbers');
type Context = { params: Promise<{ id: string }> };

const Body = z.object({
  display_name: z.string().max(DISPLAY_NAME_MAX).nullable().optional(),
  is_default: z.literal(true).optional(),
  dismiss_setup_checklist: z.literal(true).optional(),
}).strict().refine((b) => b.display_name !== undefined || b.is_default !== undefined || b.dismiss_setup_checklist !== undefined);

const notFound = () => NextResponse.json({ error: t('errors.notFound') }, { status: 404 });

export async function PATCH(request: Request, context: Context) {
  try {
    const ctx = await requireRole('admin');
    const limit = await checkRateLimit(`whatsappNumbers:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const { id } = await context.params;
    const parsed = Body.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: t('api.invalidChange') }, { status: 400 });

    const number = await withTenant(tenantOf(ctx), async (tx) => {
      if (parsed.data.is_default) await setDefaultNumber(tx, ctx.accountId, id);
      if (parsed.data.display_name !== undefined && !(await renameNumber(tx, ctx.accountId, id, parsed.data.display_name))) {
        throw new NoNumberError('not_found');
      }
      if (parsed.data.dismiss_setup_checklist && !(await dismissSetupChecklist(tx, ctx.accountId, id))) throw new NoNumberError('not_found');
      return (await listNumbers(tx, ctx.accountId)).find((n) => n.id === id) ?? null;
    });
    if (!number) return notFound();
    return NextResponse.json({ number: toNumberDto(number) });
  } catch (error) {
    if (error instanceof NoNumberError && error.reason === 'disconnected') {
      return NextResponse.json({ error: t('errors.disconnected'), code: 'whatsapp_number_disconnected' }, { status: 409 });
    }
    if (error instanceof NoNumberError) return notFound();
    return toErrorResponse(error);
  }
}

// Optional body: { release_number: true } also deregisters the number in Meta (the
// UI asks the admin to confirm it separately). No body means a plain disconnect.
const DisconnectBody = z.object({ release_number: z.boolean().optional() }).strict();

export async function DELETE(request: Request, context: Context) {
  try {
    const ctx = await requireRole('admin');
    const limit = await checkRateLimit(`whatsappNumbers:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const { id } = await context.params;
    const raw = await request.text().catch(() => '');
    let body: unknown = {};
    try {
      body = raw.trim() ? JSON.parse(raw) : {};
    } catch {
      body = null;
    }
    const parsed = DisconnectBody.safeParse(body);
    if (!parsed.success) return NextResponse.json({ error: t('api.invalidChange') }, { status: 400 });
    const exit = { release: parsed.data.release_number === true };
    // Meta exit calls (up to 10 s each) run inside the transaction, before the token is cleared.
    const outcome = await withTenant(tenantOf(ctx), (tx) => disconnectAndReport(tx, ctx.accountId, id, ctx.userId, exit),
      undefined, { timeoutMs: 45_000 });
    if (!outcome) return notFound();
    return NextResponse.json(disconnectResponse(outcome));
  } catch (error) {
    return toErrorResponse(error);
  }
}
