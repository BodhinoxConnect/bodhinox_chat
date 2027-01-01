// GET /api/whatsapp/numbers[?connected=1] — the workspace's WhatsApp numbers,
// default first (any member: the inbox filter and the campaign and flow pickers
// use it). Answers { numbers: WhatsAppNumberDto[], manualConnect: boolean }; every
// entry carries `removed` (true for a number an admin disconnected, which stays
// listed so records that still point at it can name it). `?connected=1` leaves
// those out. Never includes access or verify tokens: the list comes from
// listNumbers' fixed select and toNumberDto's allow-list. Each entry also says
// whether the caller may work on it (`accessible`, per-channel team access): the
// new-message "Send from" picker lists only those; the send route enforces it. A custom role is judged by its
// Chats level, as in the inbox; ids and names of every number stay listed, so they can be managed.
// `display_phone_number` (the number itself, digits only, for the chat link and
// QR card), `quality_rating` and `messaging_limit_tier` are sent only for numbers the caller may access; null otherwise.
// A number connected through Embedded Signup whose finish-setup checklist is
// still showing carries `setup` (approved template, test message sent).
// A number also used in the WhatsApp Business app carries `coexistence.phone_app`:
// the time, days and level of the last activity seen from the phone (no phone digits).
// `username: true`: the menu of the number offers its WhatsApp username (A06, numbers/[id]/username).
// `manualConnect`: the caller may connect a number by pasting an access token
// (workspace owners and platform admins); Settings shows only "Connect with
// Facebook" to everyone else once Embedded Signup is configured.
// `moveGuide: true`: the Connect WhatsApp dialog offers the guide for a number with another provider (NUMBER_MOVE_GUIDE_ENABLED).

import { NextResponse } from 'next/server';
import { numberMoveGuideEnabled } from '@/lib/whatsapp/number-move-flag';

import { getCurrentAccount, toErrorResponse, type AccountContext } from '@/lib/auth/account';
import { areaRole } from '@/lib/auth/custom-roles';
import { requireSession } from '@/lib/auth/session';
import { tenantOf } from '@/lib/audience/http';
import { isPlatformAdmin } from '@/lib/billing/prices';
import { withTenant } from '@/lib/db/tenant';
import { toNumberDto } from '@/lib/whatsapp/number-admin';
import { listNumbers, loadSetupProgress, needsSetupChecklist } from '@/lib/whatsapp/numbers';
import { usernameEnabled } from '@/lib/whatsapp/username';
import { allowsNumber, loadChannelAccess } from '@/lib/inbox/channel-access';

/** Owners always; admins only when their verified email is a platform admin. */
async function canConnectManually(ctx: AccountContext, request: Request): Promise<boolean> {
  if (ctx.role === 'owner') return true;
  if (ctx.role !== 'admin') return false;
  return isPlatformAdmin((await requireSession(request)).user.email);
}

export async function GET(request: Request) {
  try {
    const ctx = await getCurrentAccount();
    const connectedOnly = ['1', 'true'].includes(new URL(request.url).searchParams.get('connected') ?? '');
    const tenant = tenantOf(ctx);
    const numbers = await withTenant(tenant, async (tx) => {
      const access = await loadChannelAccess(tx, { ...tenant, role: areaRole(ctx, 'chats') ?? 'viewer' });
      const rows = await listNumbers(tx, ctx.accountId);
      const progress = await loadSetupProgress(tx, ctx.accountId, rows.filter(needsSetupChecklist));
      return rows.map((n) => {
        const accessible = allowsNumber(access, n.id);
        // The number's own phone, quality and limit only for numbers this member may work on.
        return {
          ...toNumberDto(n),
          display_phone_number: accessible ? (n.display_phone_number ?? null) : null,
          ...(accessible ? {} : { quality_rating: null, messaging_limit_tier: null }),
          accessible,
          setup: progress.get(n.id) ?? null,
          ...(usernameEnabled() && accessible && !n.removed ? { username: true } : {}),
        };
      });
    });
    return NextResponse.json(
      { numbers: connectedOnly ? numbers.filter((n) => !n.removed) : numbers, manualConnect: await canConnectManually(ctx, request),
        ...(numberMoveGuideEnabled() ? { moveGuide: true } : {}) },
      { headers: { 'Cache-Control': 'private, no-store' } }
    );
  } catch (error) {
    return toErrorResponse(error);
  }
}
