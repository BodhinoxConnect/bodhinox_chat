// v1.4-s, behind IP_ALLOWLIST_ENABLED (404 when off, before the session is read).
// GET (admins and owners): 200 { enabled, applyToApiKeys, entries: [{ range, label }], currentIp, suggestedRange }.
// PUT (owners) { enabled, applyToApiKeys, entries } (at most 50): same answer; the whole list is replaced. 400
//   invalid_range with the entry's index. An enabled list needs an entry (409 list_empty) and must hold the address the
//   request came from (409 ip_unknown, 409 current_ip_excluded), so the owner cannot lock themself out. One audit row.
import { NextResponse } from 'next/server';
import { z } from 'zod';

import { AuthError, ForbiddenError } from '@/lib/auth/errors';
import { authError } from '@/lib/auth/http';
import { loadIpAllowlist, saveIpAllowlist, type IpAllowlist, type IpEntry } from '@/lib/auth/ip-allowlist';
import { IP_ALLOWLIST_MAX, ipAllowlistEnabled } from '@/lib/auth/ip-allowlist-config';
import { parseRange, rangeMatcher, suggestedRange } from '@/lib/auth/ip-ranges';
import { requestIp } from '@/lib/auth/request-ip';
import { hasMinRole, type AccountRole } from '@/lib/auth/roles';
import { assertMutation, requireSession } from '@/lib/auth/session';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'private, no-store' };
const off = () => NextResponse.json({ error: { message: 'Not found', code: 'not_found' } }, { status: 404, headers });
const schema = z.strictObject({
  enabled: z.boolean(),
  applyToApiKeys: z.boolean(),
  entries: z.array(z.strictObject({ range: z.string().max(50), label: z.string().trim().max(60) })).max(IP_ALLOWLIST_MAX),
});

async function member(request: Request, minimum: AccountRole) {
  const session = await requireSession(request);
  if (!hasMinRole(session.role, minimum)) throw new ForbiddenError('Insufficient workspace role');
  return { session, tenant: { accountId: session.accountId, userId: session.userId, role: session.role } };
}
function answer(list: IpAllowlist, request: Request) {
  const currentIp = requestIp(request);
  return NextResponse.json({ ...list, currentIp, suggestedRange: currentIp && suggestedRange(currentIp) }, { headers });
}

export async function GET(request: Request) {
  if (!ipAllowlistEnabled()) return off();
  try {
    const { tenant } = await member(request, 'admin');
    return answer(await loadIpAllowlist(tenant), request);
  } catch (error) {
    return authError(error);
  }
}

export async function PUT(request: Request) {
  if (!ipAllowlistEnabled()) return off();
  try {
    const { session, tenant } = await member(request, 'owner');
    await assertMutation(request, session);
    const limit = await checkRateLimit(`ipAllowlist:${session.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const input = schema.parse(await request.json());
    const entries: IpEntry[] = [];
    for (const [index, entry] of input.entries.entries()) {
      const range = parseRange(entry.range);
      if (!range)
        return NextResponse.json({ error: { message: 'Not a valid address or range', code: 'invalid_range', index } }, { status: 400, headers });
      if (!entries.some((kept) => kept.range === range)) entries.push({ range, label: entry.label });
    }
    if (input.enabled) {
      const ip = requestIp(request);
      if (!entries.length) throw new AuthError('Add at least one address first', 409, 'list_empty');
      if (!ip) throw new AuthError('Your own address is unknown, so the list cannot be turned on from here', 409, 'ip_unknown');
      if (!rangeMatcher(entries.map((entry) => entry.range))(ip))
        throw new AuthError('The list must include your current address', 409, 'current_ip_excluded');
    }
    const next = { enabled: input.enabled, applyToApiKeys: input.applyToApiKeys, entries };
    await saveIpAllowlist(tenant, next);
    return answer(next, request);
  } catch (error) {
    return authError(error);
  }
}
