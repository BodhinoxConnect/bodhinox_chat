// ca2-a: a person's decision on one captured field. 404 while the switch is off, as calls/[id]/capture.
// POST agent and up with voice.review who may see the call; mutation origin and CSRF checked. A custom role also needs Use on
// contacts for all three (403):
//   { action: 'approve', seen_value: string | null }  seen_value is the current_value the screen showed
//   { action: 'reject' } | { action: 'undo' }
//   200 { field: CapturedField }; 400 'invalid'; 404 'not_found'; 409 'already_decided' | 'value_changed' (read again) |
//   'no_contact' | 'field_gone' (the custom field was deleted or takes other values now) | 'not_undoable'.
import { z } from 'zod';
import { CALL_ACTION_LIMIT } from '@/lib/calls/limits';
import { decideCapture } from '@/lib/voice/captures';
import { json, notFound, routeId, voiceRoute, type Params } from '../../_lib/guard';

const bodySchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('approve'), seen_value: z.string().max(10_000).nullable() }),
  z.strictObject({ action: z.literal('reject') }),
  z.strictObject({ action: z.literal('undo') }),
]);

export async function POST(request: Request, { params }: Params) {
  return voiceRoute(request, { role: 'agent', permission: 'voice.review', limit: { name: 'capture-decide', rule: CALL_ACTION_LIMIT }, capture: true }, async (member) => {
    const id = await routeId(params);
    if (!id) return notFound();
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return json({ error: 'invalid', code: 'invalid' }, 400);
    return json({ field: await decideCapture(member, id, parsed.data) });
  });
}
