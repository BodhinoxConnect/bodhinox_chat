// ca1-e how an AI agent sounds on a phone call. 404 while VOICE_AGENT_ENABLED is off, and for an agent of another workspace.
// GET  agent and up with voice.use: { profile, can_edit, workspace, has_line, openers }; no stored row reads as off.
// PUT  admin with voice.settings and the plan feature (402 'plan_required'); the same reply. 400 'invalid_voice' for a voice that
//      is not listed for the main language, 'invalid_speed', 'invalid'. Audited: the names of the changed fields, never the greeting.
import { z } from 'zod';

import { RATE_LIMITS } from '@/lib/rate-limit';
import { MAX_CALL_SECONDS, MIN_CALL_SECONDS, VOICE_FORMALITIES, VOICE_GREETING_MAX, VOICE_LANGUAGES } from '@/lib/voice/config';
import { getVoiceProfile, saveVoiceProfile } from '@/lib/voice/settings';
import { json, notFound, routeId, voiceRoute, type Params } from '../../../_lib/guard';

export const runtime = 'nodejs';

const bodySchema = z.strictObject({
  enabled: z.boolean(),
  language: z.enum(VOICE_LANGUAGES),
  switch_languages: z.array(z.enum(VOICE_LANGUAGES)).max(VOICE_LANGUAGES.length),
  voice_name: z.string().min(1).max(64).nullable(),
  speed: z.number(),
  formality: z.enum(VOICE_FORMALITIES),
  // Characters as PostgreSQL counts them. It cannot store NUL.
  greeting: z.string().trim().refine((text) => [...text].length <= VOICE_GREETING_MAX && !text.includes('\0')).nullable()
    .transform((text) => text || null),
  max_call_seconds: z.int().min(MIN_CALL_SECONDS).max(MAX_CALL_SECONDS).multipleOf(60).nullable(),
}).refine((body) => new Set([body.language, ...body.switch_languages]).size === body.switch_languages.length + 1);

export const GET = (request: Request, { params }: Params) => voiceRoute(request,
  { role: 'agent', permission: 'voice.use', limit: { name: 'profile-read', rule: { limit: 120, windowMs: 60_000 } } },
  async (member) => {
    const id = await routeId(params);
    return id ? json(await getVoiceProfile(member, id)) : notFound();
  });

export const PUT = (request: Request, { params }: Params) => voiceRoute(request,
  { role: 'admin', permission: 'voice.settings', limit: { name: 'profile', rule: RATE_LIMITS.adminAction } },
  async (member) => {
    const id = await routeId(params);
    if (!id) return notFound();
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return json({ error: 'invalid', code: 'invalid' }, 400);
    return json(await saveVoiceProfile(member, id, parsed.data));
  });
