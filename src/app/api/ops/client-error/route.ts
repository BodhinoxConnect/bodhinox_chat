// POST /api/ops/client-error (v1.1-b): a browser render-error report from app/error.tsx,
// app/(dashboard)/error.tsx or app/global-error.tsx (src/lib/ops/client-error.ts), forwarded to the
// error tracker. Unauthenticated by design: the browser sends no cookie (credentials 'omit'), so no
// session, role or CSRF token applies and src/proxy.ts lets it through. Protection, in order:
//   404 { code: 'not_found' }  error tracking is off (ERROR_TRACKING_ENABLED / ERROR_TRACKING_DSN)
//   403 { code: 'forbidden' }  Origin is not APP_URL's origin, or a cross-site fetch
//   429 { code: 'rate_limited' } over 10 a minute from one IP or 300 a minute in all (in memory, per
//                              instance; nothing is written to the database)
//   413 { code: 'too_large' }  body over 4096 bytes
//   400 { code: 'invalid' }    not exactly { v: 1, boundary, name, digest?, build?, route, frames? }
//   204 (no body)              forwarded: class name, route template, build, digest and
//                              /_next/static/ frames only. Never a message; nothing stored or logged.
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { assertOrigin } from '@/lib/auth/csrf';
import { BodyTooLargeError, readBoundedBody } from '@/lib/api/bounded-body';
import { checkLocalRateLimit } from '@/lib/rate-limit';
import { errorTrackingConfig, reportClientReport } from '@/lib/ops/error-report';
import { allowedTags, REDACTED, type ErrorReport } from '@/lib/ops/error-scrub';
import { clientRouteTemplate } from '@/lib/ops/route-template';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_BODY = 4096;
const frame = z.strictObject({
  f: z.string().regex(/^\/_next\/static\/[A-Za-z0-9_\-./~%[\]()@]{1,200}$/),
  l: z.number().int().min(0).max(1e7),
  c: z.number().int().min(0).max(1e7),
  fn: z.string().regex(/^[A-Za-z0-9_$.<> [\]]{1,80}$/).optional(),
});
const schema = z.strictObject({
  v: z.literal(1),
  boundary: z.enum(['page', 'global']),
  name: z.string().regex(/^[A-Z][A-Za-z0-9]{0,63}$/),
  digest: z.string().regex(/^[A-Za-z0-9]{1,64}$/).optional(),
  build: z.string().regex(/^[0-9a-f]{7,40}$/).optional(),
  route: z.string().max(200),
  frames: z.array(frame).max(30).optional(),
});

const fail = (status: number, code: string) => NextResponse.json({ code }, { status, headers: { 'Cache-Control': 'no-store' } });

/** Rightmost x-forwarded-for hop, the same rule as src/lib/auth/http.ts. */
function clientIp(request: Request): string {
  const forwarded = request.headers.get('x-forwarded-for')?.split(',').map((hop) => hop.trim()).filter(Boolean).at(-1);
  return (forwarded || request.headers.get('x-real-ip')?.trim() || 'unknown').slice(0, 64);
}

export async function POST(request: Request) {
  if (!errorTrackingConfig()) return fail(404, 'not_found');
  try {
    try { assertOrigin(request); } catch { return fail(403, 'forbidden'); }
    const perIp = checkLocalRateLimit(`client-error:ip:${clientIp(request)}`, { limit: 10, windowMs: 60_000 });
    if (!perIp.success) return fail(429, 'rate_limited');
    const all = checkLocalRateLimit('client-error:all', { limit: 300, windowMs: 60_000 });
    if (!all.success) return fail(429, 'rate_limited');
    let raw: Uint8Array;
    try { raw = await readBoundedBody(request, MAX_BODY); } catch (error) {
      if (error instanceof BodyTooLargeError) return fail(413, 'too_large');
      return fail(400, 'invalid');
    }
    let json: unknown;
    try { json = JSON.parse(new TextDecoder().decode(raw)); } catch { return fail(400, 'invalid'); }
    const parsed = schema.safeParse(json);
    if (!parsed.success) return fail(400, 'invalid');
    const body = parsed.data;
    const report: ErrorReport = {
      name: body.name,
      message: REDACTED,
      frames: (body.frames ?? []).map((f) => ({ file: f.f, line: f.l, col: f.c, inApp: true, ...(f.fn ? { fn: f.fn } : {}) })),
      level: 'error',
      tags: allowedTags({ source: 'client', boundary: body.boundary, route: clientRouteTemplate(body.route), build: body.build, digest: body.digest }),
    };
    reportClientReport(report);
    return new NextResponse(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    console.error('[ops] client-error failed', error instanceof Error ? error.name : 'Error');
    return fail(500, 'error');
  }
}
