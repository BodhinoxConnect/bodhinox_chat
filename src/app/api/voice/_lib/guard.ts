// Shared checks of every /api/voice route (ca1-e), in one fixed order: the switch (404 before the session is read) -> role
// from the live session -> mutation origin and CSRF (every method except GET) -> permission -> rate limit -> the route.
// Responses are private, no-store. An error carries a code only: no words, numbers, tokens or room names.
import { NextResponse } from 'next/server';
import { z } from 'zod';

import { AuthError } from '@/lib/auth/errors';
import { requireRole, toErrorResponse, type AccountContext } from '@/lib/auth/account';
import { requirePermission, type FeaturePermission } from '@/lib/auth/permissions';
import { assertMutation, requireSession } from '@/lib/auth/session';
import { PlanLimitError } from '@/lib/billing/entitlements';
import { checkRateLimit, rateLimitResponse, type RateLimitOptions } from '@/lib/rate-limit';
import { voiceActionsEnabled, voiceAgentEnabled, voiceCaptureEnabled, voiceLinesEnabled } from '@/lib/voice/flag';

export const headers = { 'Cache-Control': 'private, no-store' };

export type Params = { params: Promise<{ id: string }> };

/** The signed-in member of a voice route: a tenant context whose member and role (their level of calls) are always known. */
export interface VoiceMember { accountId: string; userId: string; role: AccountContext['role']; customRole?: AccountContext['customRole'] }

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** A line break, or a character nobody sees (zero width, reading direction). Indian scripts need the two joiners U+200C and U+200D. */
const HIDDEN = /(?![\u200C\u200D])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

/** ca3-b: a name staff read in the console: one line of 1 to `max` characters, with a letter or a digit one can see, and nothing hidden in it. */
export const nameText = (max: number) => z.string().trim().refine((text) => /(?!\p{DI})[\p{L}\p{N}]/u.test(text) && [...text].length <= max && !HIDDEN.test(text));

export const notFound = () => json({ error: 'not_found', code: 'not_found' }, 404);

export const json = (body: unknown, status = 200): Response => NextResponse.json(body, { status, headers });

/** The id from the path in lower case, or null when it is not a UUID (answer notFound()). */
export async function routeId(params: Params['params']): Promise<string | null> {
  const { id } = await params;
  return typeof id === 'string' && UUID.test(id) ? id.toLowerCase() : null;
}

/** An error the voice libraries throw on purpose: a lower-case `code` and the HTTP `status` to answer. */
function refusal(error: unknown): { code: string; status: number } | null {
  if (!(error instanceof Error)) return null;
  const { code, status } = error as Error & { code?: unknown; status?: unknown };
  return typeof code === 'string' && /^[a-z][a-z0-9_]{0,59}$/.test(code) && Number.isInteger(status)
    && (status as number) >= 400 && (status as number) <= 599 ? { code, status: status as number } : null;
}

export function failure(error: unknown): Response {
  if (error instanceof PlanLimitError) return json({ error: 'plan_required', code: 'plan_required' }, 402);
  const refused = error instanceof AuthError ? null : refusal(error);
  if (refused) return json({ error: refused.code, code: refused.code }, refused.status);
  const response = toErrorResponse(error);
  response.headers.set('Cache-Control', headers['Cache-Control']);
  return response;
}

export interface VoiceAccess {
  /** The lowest role, checked before the permission. */
  role: 'agent' | 'admin' | 'owner';
  /** Null: it depends on the body, so the route asks for it itself, before anything else. */
  permission: FeaturePermission | null;
  /** Counted per member under `voice:<name>:<user>`. */
  limit: { name: string; rule: RateLimitOptions };
  /** Deleting a call, as a person may ask for erasure after voice was switched off, and seeing the calling balance, which decides itself. */
  evenWhenOff?: true;
  /** ca2-a: also needs VOICE_CAPTURE_ENABLED. */
  capture?: true;
  /** ca2-b: also needs VOICE_ACTIONS_ENABLED. */
  actions?: true;
  /** ca3-b: also needs VOICE_LINES_ENABLED, which counts without the calling switch elsewhere. */
  lines?: true;
}

/** Runs `route` for a member who passed every check above. `route` reads the body itself, after the checks. */
export async function voiceRoute(request: Request, access: VoiceAccess, route: (member: VoiceMember) => Promise<Response>): Promise<Response> {
  const on = access.capture ? voiceCaptureEnabled() : access.actions ? voiceActionsEnabled() : voiceAgentEnabled() && (!access.lines || voiceLinesEnabled());
  if (!access.evenWhenOff && !on) return notFound();
  try {
    const { accountId, userId, role, customRole } = await requireRole(access.role);
    if (request.method !== 'GET') await assertMutation(request, await requireSession(request));
    const member: VoiceMember = { accountId, userId, role, ...(customRole && { customRole }) };
    if (access.permission) await requirePermission(member, access.permission);
    const limit = await checkRateLimit(`voice:${access.limit.name}:${userId}`, access.limit.rule);
    if (!limit.success) return rateLimitResponse(limit);
    return await route(member);
  } catch (error) {
    return failure(error);
  }
}
