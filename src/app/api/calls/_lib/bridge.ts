// Shared steps of the v2.0-h bridge routes: 404 before the session while the bridge switch is off, then callGuard.
import { callBridgeEnabled } from '@/lib/calls/bridge-flag';
import type { Member } from '@/lib/calls/call-actions';
import { callGuard, callId, failure, memberOf, notFound } from './guard';

export type BridgeParams = { params: Promise<{ bridgeId: string }> };

/** The bridge id from the path, or null when it is not a UUID. */
export const bridgeId = (params: BridgeParams['params']) => callId(params.then((p) => ({ id: p.bridgeId })));

/** One bridge action: switch, guard, id, then the work; errors become their status. */
export async function bridgeAction(
  request: Request, id: () => Promise<string | null>, run: (member: Member, id: string) => Promise<Response>,
): Promise<Response> {
  if (!callBridgeEnabled()) return notFound();
  try {
    const ctx = await callGuard(request);
    if (ctx instanceof Response) return ctx;
    const target = await id();
    if (!target) return notFound();
    return await run(memberOf(ctx), target);
  } catch (error) {
    return failure(error);
  }
}
