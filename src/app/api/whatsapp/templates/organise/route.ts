// /api/whatsapp/templates/organise — bulk archive, bulk delete and team limits (v3.1-d), owners and admins only.
// 404 while TEMPLATE_ORGANISE_ENABLED is off.
// GET: { hidden: archived templates and those being deleted, limits: [{ template_id, team_ids }] }.
// POST { action: 'usage' | 'archive' | 'unarchive' | 'set_teams' | 'delete', ids: 1 to 100 template ids, team_ids?: 0 to 20 }:
//   { results: [{ id, result }], usage? }. 'usage' only reads: what uses each template, for the delete dialog.
//   'delete' queues one job per template and refuses one a scheduled, sending or paused campaign uses.
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { toErrorResponse } from '@/lib/auth/account';
import { AuthError, ForbiddenError } from '@/lib/auth/errors';
import { hasMinRole } from '@/lib/auth/roles';
import { assertMutation, requireSession, type AuthContext } from '@/lib/auth/session';
import { getT } from '@/lib/i18n/translate';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import {
  archiveTemplates, listHiddenTemplates, listTeamLimits, ORGANISE_LIMITS, readTemplateUsage, requestTemplateDeletes,
  setTemplateTeams, unarchiveTemplates, UnknownTeamError, type Member, type OrganiseOutcome,
} from '@/lib/whatsapp/template-organise';
import { templateOrganiseEnabled } from '@/lib/whatsapp/template-organise-flag';

export const runtime = 'nodejs';

const t = getT('Api.templates.organise');
const headers = { 'Cache-Control': 'private, no-store' };
const notFound = () => NextResponse.json({ error: 'Not found' }, { status: 404, headers });

const uuid = z.string().uuid().transform((id) => id.toLowerCase());
const bodySchema = z.object({
  action: z.enum(['usage', 'archive', 'unarchive', 'set_teams', 'delete']),
  ids: z.array(uuid).min(1).max(ORGANISE_LIMITS.ids).refine((ids) => new Set(ids).size === ids.length),
  team_ids: z.array(uuid).max(ORGANISE_LIMITS.teams).optional(),
}).strict().refine((body) => body.action !== 'set_teams' || body.team_ids !== undefined);

async function requireAdmin(request: Request): Promise<{ session: AuthContext; member: Member }> {
  const session = await requireSession(request);
  if (!hasMinRole(session.role, 'admin')) throw new ForbiddenError(t('adminOnly'));
  return { session, member: { accountId: session.accountId, userId: session.userId, role: session.role } };
}

async function readBody(request: Request): Promise<z.infer<typeof bodySchema>> {
  if (Number(request.headers.get('content-length') ?? 0) > ORGANISE_LIMITS.bodyBytes) throw new AuthError(t('invalid'), 400);
  const text = await request.text();
  if (Buffer.byteLength(text) > ORGANISE_LIMITS.bodyBytes) throw new AuthError(t('invalid'), 400);
  let json: unknown;
  try { json = JSON.parse(text); } catch { throw new AuthError(t('invalid'), 400); }
  const parsed = bodySchema.safeParse(json);
  if (!parsed.success) throw new AuthError(t('invalid'), 400);
  return parsed.data;
}

export async function GET(request: Request) {
  if (!templateOrganiseEnabled()) return notFound();
  try {
    const { member } = await requireAdmin(request);
    const [hidden, limits] = await Promise.all([listHiddenTemplates(member), listTeamLimits(member)]);
    return NextResponse.json({ hidden, limits }, { headers });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function POST(request: Request) {
  if (!templateOrganiseEnabled()) return notFound();
  try {
    const { session, member } = await requireAdmin(request);
    await assertMutation(request, session);
    const limit = await checkRateLimit(`template-organise:${member.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const { action, ids, team_ids: teamIds } = await readBody(request);

    /** 'done' for each id the change reached; the rest are unknown here or not in a state it applies to. */
    const outcomes = (changed: string[]): OrganiseOutcome[] =>
      ids.map((id) => ({ id, result: changed.includes(id) ? 'done' : 'not_found' }));

    if (action === 'usage') {
      const usage = await readTemplateUsage(member, ids);
      return NextResponse.json({ results: outcomes(Object.keys(usage)), usage }, { headers });
    }
    const results = action === 'delete' ? await requestTemplateDeletes(member, ids)
      : outcomes(await (action === 'archive' ? archiveTemplates(member, ids)
        : action === 'unarchive' ? unarchiveTemplates(member, ids)
          : setTemplateTeams(member, ids, teamIds ?? [])));
    return NextResponse.json({ results }, { headers });
  } catch (error) {
    if (error instanceof UnknownTeamError)
      return NextResponse.json({ error: t('unknownTeam'), code: 'unknown_team' }, { status: 400, headers });
    return toErrorResponse(error);
  }
}
