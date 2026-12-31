// A06 (107) the number's own WhatsApp username. 404 not_available on both methods while WHATSAPP_USERNAME_ENABLED is off.
// GET any member who may work on the number: 200 { username, state: 'none'|'reserved'|'active'|null, managed_in_app, suggestions }.
//     suggestions only for admins. A number that is also in the WhatsApp Business app answers managed_in_app without asking Meta.
// PUT { username } admins: asks Meta once, 200 as GET (without suggestions). 400 invalid_username { reason } | invalid_request;
//     413 too_large; 422 with one code for each refusal of Meta (src/lib/whatsapp/username.ts); 502 unclear
//     { username?, state? as read again }: no clear answer, the name was read again and never sent a second time.
// Both: 404 not_found (also another workspace's number), 409 disconnected, 429; GET 502 read_failed.
// Nothing is stored. The audit entry is written before Meta is asked and names the number, not the username.
// The token and Meta's own words never leave the server.
import { NextResponse } from 'next/server';
import { z } from 'zod';

import { tenantOf } from '@/lib/audience/http';
import { getCurrentAccount, requireRole, toErrorResponse, type AccountContext } from '@/lib/auth/account';
import { atLeast } from '@/lib/auth/member-access';
import { assertMutation, requireSession } from '@/lib/auth/session';
import { readJsonBody } from '@/lib/data/body';
import { ContractError } from '@/lib/data/contracts';
import { withTenant } from '@/lib/db/tenant';
import { allowsNumber, loadChannelAccess } from '@/lib/inbox/channel-access';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { decrypt } from '@/lib/whatsapp/encryption';
import { getNumberUsername, getUsernameSuggestions, setNumberUsername } from '@/lib/whatsapp/meta-api';
import { assertNumberConnected, getNumberConfig, NoNumberError } from '@/lib/whatsapp/numbers';
import {
  normalizeUsername, usernameEnabled, usernameProblem, usernameRefusal, type UsernameNow, type UsernameView,
} from '@/lib/whatsapp/username';

/** Each read is up to two Meta calls. */
const READ_LIMIT = { limit: 60, windowMs: 60_000 };
const MAX_BYTES = 1024;
const MAX_SUGGESTIONS = 10;
const headers = { 'Cache-Control': 'private, no-store' };
const bodySchema = z.object({ username: z.string().max(200) }).strict();

type Params = { params: Promise<{ id: string }> };

const refuse = (code: string, status: number, detail: object = {}) => NextResponse.json({ ...detail, error: code, code }, { status, headers });
const view = (now: UsernameNow, extra: Partial<UsernameView> = {}) =>
  NextResponse.json({ ...now, managed_in_app: false, suggestions: [], ...extra } satisfies UsernameView, { headers });
const managedInApp = () => view({ username: null, state: null }, { managed_in_app: true });

function failure(error: unknown): NextResponse {
  if (error instanceof NoNumberError) return error.reason === 'disconnected' ? refuse('disconnected', 409) : refuse('not_found', 404);
  if (error instanceof ContractError) return error.status === 413 ? refuse('too_large', 413) : refuse('invalid_request', 400);
  return toErrorResponse(error);
}

function logMeta(action: 'read' | 'suggestions' | 'save', error: unknown) {
  const code = error && typeof error === 'object' && 'code' in error ? (error as { code: unknown }).code : null;
  console.error(`[whatsapp-username] ${action} failed`, { code });
}

/** The connected number with its token, or null when only the phone app may change its name. `audit` records the change that follows. */
function loadNumber(ctx: AccountContext, id: string, audit = false) {
  const tenant = tenantOf(ctx);
  return withTenant(tenant, async (tx) => {
    const row = await getNumberConfig(tx, ctx.accountId, id);
    if (!allowsNumber(await loadChannelAccess(tx, tenant), row.id)) throw new NoNumberError('not_found');
    assertNumberConnected(row);
    if (row.coexistence_onboarded_at) return null;
    const number = { phoneNumberId: row.phone_number_id, accessToken: decrypt(row.access_token) };
    if (audit) {
      await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id)
        VALUES(${ctx.accountId}::uuid,${ctx.userId}::uuid,'whatsapp.username.requested',${row.id})`;
    }
    return number;
  });
}

export async function GET(_request: Request, { params }: Params) {
  if (!usernameEnabled()) return refuse('not_available', 404);
  try {
    const ctx = await getCurrentAccount();
    const limit = await checkRateLimit(`whatsappUsernameRead:${ctx.userId}`, READ_LIMIT);
    if (!limit.success) return rateLimitResponse(limit);
    const number = await loadNumber(ctx, (await params).id);
    if (!number) return managedInApp();
    try {
      const [now, suggestions] = await Promise.all([
        getNumberUsername(number),
        // Only a help: without them the form still works.
        atLeast(ctx.role, 'admin') ? getUsernameSuggestions(number).catch((error) => { logMeta('suggestions', error); return []; }) : [],
      ]);
      const names = [...new Set(suggestions.map(normalizeUsername))].filter((name) => !usernameProblem(name) && name !== now.username);
      return view(now, { suggestions: names.slice(0, MAX_SUGGESTIONS) });
    } catch (error) {
      logMeta('read', error);
      const code = usernameRefusal(error);
      if (code === 'phone_app') return managedInApp();
      // A read sends no name, so these two would say something wrong.
      return code && code !== 'invalid_username' && code !== 'refused' ? refuse(code, 422) : refuse('read_failed', 502);
    }
  } catch (error) {
    return failure(error);
  }
}

export async function PUT(request: Request, { params }: Params) {
  if (!usernameEnabled()) return refuse('not_available', 404);
  try {
    const ctx = await requireRole('admin');
    await assertMutation(request, await requireSession(request));
    const limit = await checkRateLimit(`whatsappUsername:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const parsed = bodySchema.safeParse(await readJsonBody(request, MAX_BYTES));
    if (!parsed.success) return refuse('invalid_request', 400);
    const username = normalizeUsername(parsed.data.username);
    const reason = usernameProblem(username);
    if (reason) return refuse('invalid_username', 400, { reason });

    const number = await loadNumber(ctx, (await params).id, true);
    if (!number) return refuse('phone_app', 422);
    try {
      const state = await setNumberUsername({ ...number, username });
      if (state) return view({ username, state });
    } catch (error) {
      logMeta('save', error);
      const code = usernameRefusal(error);
      if (code) return refuse(code, 422);
    }
    // No clear answer: read the name again, never send it again.
    const now = await getNumberUsername(number).catch((error) => { logMeta('read', error); return null; });
    return now?.username?.toLowerCase() === username ? view(now) : refuse('unclear', 502, now ?? {});
  } catch (error) {
    return failure(error);
  }
}
