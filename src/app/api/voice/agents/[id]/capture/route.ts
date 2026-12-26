// ca2-a: which contact fields an AI agent's calls are searched for, and whether a sure value may fill an empty field without
// staff (off by default). 404 while the switch is off, and for an agent of another workspace.
// GET agent and up with voice.use: { capture: { fields, auto_write }, can_edit, options, version } (CaptureSettingsPage).
// PUT admin with voice.settings and the plan feature (402 'plan_required'): { fields, auto_write, version }, the version last read; the same reply. 400 'invalid',
//     'invalid_field' for one that is no option. 409 'changed_elsewhere' when somebody else saved since. Audited as voice.capture.updated.
import { z } from 'zod';
import { RATE_LIMITS } from '@/lib/rate-limit';
import { getCaptureSettings, MAX_CAPTURE_FIELDS, saveCaptureSettings } from '@/lib/voice/captures';
import { versionSchema } from '@/lib/voice/settings-version';
import { json, notFound, routeId, voiceRoute, type Params } from '../../../_lib/guard';

const bodySchema = z.strictObject({
  fields: z.array(z.string().max(60)).max(MAX_CAPTURE_FIELDS).refine((fields) => new Set(fields).size === fields.length),
  auto_write: z.boolean(),
  version: versionSchema,
});

export const GET = (request: Request, { params }: Params) => voiceRoute(request,
  { role: 'agent', permission: 'voice.use', limit: { name: 'capture-settings-read', rule: { limit: 120, windowMs: 60_000 } }, capture: true },
  async (member) => {
    const id = await routeId(params);
    return id ? json(await getCaptureSettings(member, id)) : notFound();
  });

export const PUT = (request: Request, { params }: Params) => voiceRoute(request,
  { role: 'admin', permission: 'voice.settings', limit: { name: 'capture-settings', rule: RATE_LIMITS.adminAction }, capture: true },
  async (member) => {
    const id = await routeId(params);
    if (!id) return notFound();
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return json({ error: 'invalid', code: 'invalid' }, 400);
    const { version, ...input } = parsed.data;
    return json(await saveCaptureSettings(member, id, input, version));
  });
