// GET /api/account/locale — the signed-in member's interface language and region format. Any member.
//   200 { language, workspace_language, effective, changed, available } and sets the bodhinox_locale cookie to
//   `effective` (the member's choice, else the workspace default, else the deployment default).
//   `changed` is true when the browser's cookie differed, so the client reloads its messages.
//   `available` lists the languages this deployment offers (the core four plus APP_EXTRA_LOCALES).
//   Also { region_format, workspace_region_format, effective_region, region_changed, regions } (v1.1-q), with the region in
//   the bodhinox_region cookie. The browser's formatters read it, so it is not httpOnly. While REGION_FORMAT_ENABLED
//   is off these are null, false and [], and a cookie left from before is cleared.
// PUT /api/account/locale — { language?: one of `available`, or null; region_format?: one of `regions`, or null } stores the
//   member's own choice (null follows the workspace default). 200 same shape; 400 invalid_language or invalid_region.

import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';

import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { effectiveRegion, isRegionFormat, REGION_COOKIE, REGION_FORMATS, regionFormatEnabled, type RegionFormat } from '@/lib/format/region';
import { effectiveLocale, enabledLocales, isAppLocale, LOCALE_COOKIE, type AppLocale } from '@/lib/i18n/locales';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { getMemberPreferences, saveMemberLanguage, saveMemberRegion, type MemberPreferences } from '@/lib/settings/member-preferences';
import { getWorkspaceSettings, type WorkspaceSettings } from '@/lib/settings/workspace-settings';

const PRIVATE = { 'Cache-Control': 'private, no-store' };
const YEAR = 365 * 24 * 60 * 60;

async function respond(member: MemberPreferences, workspace: WorkspaceSettings) {
  const effective = effectiveLocale(member.language, workspace.default_language);
  const region = effectiveRegion(member.region_format, workspace.region_format);
  const jar = await cookies();
  const current = jar.get(LOCALE_COOKIE)?.value;
  const currentRegion = jar.get(REGION_COOKIE)?.value;
  const response = NextResponse.json(
    {
      language: member.language, workspace_language: workspace.default_language, effective, changed: current !== effective, available: enabledLocales(),
      region_format: member.region_format, workspace_region_format: workspace.region_format, effective_region: region,
      region_changed: (currentRegion || null) !== region, regions: regionFormatEnabled() ? REGION_FORMATS : [],
    },
    { headers: PRIVATE },
  );
  const cookie = { path: '/', sameSite: 'lax', secure: process.env.NODE_ENV === 'production' } as const;
  response.cookies.set(LOCALE_COOKIE, effective, { ...cookie, httpOnly: true, maxAge: YEAR });
  if (region) response.cookies.set(REGION_COOKIE, region, { ...cookie, maxAge: YEAR });
  else if (currentRegion !== undefined) response.cookies.set(REGION_COOKIE, '', { ...cookie, maxAge: 0 });
  return response;
}

export async function GET() {
  try {
    const ctx = await getCurrentAccount();
    const tenant = tenantOf(ctx);
    const [member, workspace] = await Promise.all([getMemberPreferences(tenant), getWorkspaceSettings(tenant)]);
    return respond(member, workspace);
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function PUT(request: Request) {
  try {
    const ctx = await getCurrentAccount();
    const limit = await checkRateLimit(`locale:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const keys = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : null;
    if (!body || !keys?.length || keys.some((key) => key !== 'language' && key !== 'region_format')
      || (keys.includes('language') && body.language !== null && !isAppLocale(body.language)))
      return NextResponse.json({ error: 'invalid_language', code: 'invalid_language' }, { status: 400 });
    if (keys.includes('region_format') && (!regionFormatEnabled() || (body.region_format !== null && !isRegionFormat(body.region_format))))
      return NextResponse.json({ error: 'invalid_region', code: 'invalid_region' }, { status: 400 });
    const tenant = tenantOf(ctx);
    if (keys.includes('language')) await saveMemberLanguage(tenant, body.language as AppLocale | null);
    if (keys.includes('region_format')) await saveMemberRegion(tenant, body.region_format as RegionFormat | null);
    const [member, workspace] = await Promise.all([getMemberPreferences(tenant), getWorkspaceSettings(tenant)]);
    return respond(member, workspace);
  } catch (error) {
    return toErrorResponse(error);
  }
}
