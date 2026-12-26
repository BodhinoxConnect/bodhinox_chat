// ca2-b: what an AI agent may do during a call. 404 while the switch is off, and for an agent of another workspace.
// GET agent and up with voice.use: { actions, can_edit, options, version } (ActionSettingsPage).
// PUT admin with voice.settings and the plan feature (402 'plan_required'): { actions, version }, the version last read; the same reply. 400 'invalid'.
//     409 'changed_elsewhere' when somebody else saved since. 403 when a
//     custom role lacks the area of an action it switches on. Audited as voice.actions.updated.
import { z } from 'zod';
import { RATE_LIMITS } from '@/lib/rate-limit';
import { VOICE_ACTION_NAMES } from '@/lib/voice/actions/registry';
import { getActionSettings, saveActionSettings } from '@/lib/voice/actions/settings';
import { versionSchema } from '@/lib/voice/settings-version';
import { json, notFound, routeId, voiceRoute, type Params } from '../../../_lib/guard';

const bodySchema = z.strictObject({
  actions: z.array(z.enum(VOICE_ACTION_NAMES)).max(VOICE_ACTION_NAMES.length).refine((actions) => new Set(actions).size === actions.length),
  version: versionSchema,
});

export const GET = (request: Request, { params }: Params) => voiceRoute(request,
  { role: 'agent', permission: 'voice.use', limit: { name: 'action-settings-read', rule: { limit: 120, windowMs: 60_000 } }, actions: true },
  async (member) => {
    const id = await routeId(params);
    return id ? json(await getActionSettings(member, id)) : notFound();
  });

export const PUT = (request: Request, { params }: Params) => voiceRoute(request,
  { role: 'admin', permission: 'voice.settings', limit: { name: 'action-settings', rule: RATE_LIMITS.adminAction }, actions: true },
  async (member) => {
    const id = await routeId(params);
    if (!id) return notFound();
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return json({ error: 'invalid', code: 'invalid' }, 400);
    return json(await saveActionSettings(member, id, parsed.data.actions, parsed.data.version));
  });
