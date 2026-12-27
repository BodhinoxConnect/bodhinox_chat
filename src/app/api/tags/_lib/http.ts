/** What the tag routes (A07, 150) share: off is a 404 before anything is read, then session, role, CSRF proof and rate limit. */
import type { NextResponse } from 'next/server';

import { toErrorResponse } from '@/lib/auth/account';
import { MAX_TAG_BODY, TagManageError } from '@/lib/contacts/tag-manage';
import { contactToolsEnabled } from '@/lib/contacts/tools-flag';
import { readJsonBody } from '@/lib/data/body';
import { ContractError } from '@/lib/data/contracts';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { isId, json, staffCaller, type StaffCaller } from '../../appointments/_lib/http';

export const tagBody = (request: Request) => readJsonBody(request, MAX_TAG_BODY);
export async function tagId({ params }: { params: Promise<{ id: string }> }): Promise<string> {
  const { id } = await params;
  if (!isId(id)) throw new TagManageError('not_found');
  return id;
}

/** `list`: every member reads. `usage`: names flows and rules, so admins only. `write` and `bulk` change tags: admins, 60 and 10 a minute. */
const KINDS = {
  list: { min: 'viewer', mutation: false, limit: null },
  usage: { min: 'admin', mutation: false, limit: RATE_LIMITS.send },
  write: { min: 'admin', mutation: true, limit: RATE_LIMITS.send },
  bulk: { min: 'admin', mutation: true, limit: { limit: 10, windowMs: 60_000 } },
} as const;

export async function tagCall(request: Request, kind: keyof typeof KINDS, work: (caller: StaffCaller) => Promise<unknown>): Promise<NextResponse> {
  if (!contactToolsEnabled()) return json({ error: 'not_found', code: 'not_found' }, 404);
  try {
    const { min, mutation, limit } = KINDS[kind];
    const caller = await staffCaller(request, { min, mutation });
    if (limit) {
      const result = await checkRateLimit(`tags:${kind}:${caller.userId}`, limit);
      if (!result.success) return rateLimitResponse(result);
    }
    return json(await work(caller));
  } catch (error) {
    if (error instanceof TagManageError) return json({ error: error.code, code: error.code }, error.status);
    if (error instanceof ContractError) return error.status === 413 ? json({ error: 'too_large', code: 'too_large' }, 413) : json({ error: 'invalid_tag', code: 'invalid_tag' }, 400);
    return toErrorResponse(error);
  }
}
