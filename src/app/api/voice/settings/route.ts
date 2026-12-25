// ca1-e the workspace's AI calling settings. 404 while VOICE_AGENT_ENABLED is off. Admin with voice.settings.
// GET  { settings, plan, workspace_name }; no stored row reads as voice off.
// PUT  every field plus consent_confirmed; the same reply. 400 'consent_required' when voice and recording would both be on and
//      nobody has confirmed that callers are told; 402 'plan_required' when voice is turned on without the plan feature
//      (turning it off never needs it), or when a workspace without it and without old calls saves for the first time; 400 'invalid'. Audited: voice.settings.updated.
import { z } from 'zod';

import { RATE_LIMITS } from '@/lib/rate-limit';
import { MAX_CALL_SECONDS, MAX_VOICE_RETENTION_DAYS, MIN_CALL_SECONDS, MIN_VOICE_RETENTION_DAYS } from '@/lib/voice/config';
import { getVoiceSettings, saveVoiceSettings } from '@/lib/voice/settings';
import { json, voiceRoute } from '../_lib/guard';

export const runtime = 'nodejs';

const bodySchema = z.strictObject({
  enabled: z.boolean(),
  recording_mode: z.enum(['off', 'on']),
  retention_days: z.int().min(MIN_VOICE_RETENTION_DAYS).max(MAX_VOICE_RETENTION_DAYS),
  // Whole minutes, as the screen shows them.
  default_max_call_seconds: z.int().min(MIN_CALL_SECONDS).max(MAX_CALL_SECONDS).multipleOf(60),
  consent_confirmed: z.boolean(),
});

export const GET = (request: Request) => voiceRoute(request,
  { role: 'admin', permission: 'voice.settings', limit: { name: 'settings-read', rule: { limit: 120, windowMs: 60_000 } } },
  async (member) => json(await getVoiceSettings(member)));

export const PUT = (request: Request) => voiceRoute(request,
  { role: 'admin', permission: 'voice.settings', limit: { name: 'settings', rule: RATE_LIMITS.adminAction } },
  async (member) => {
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return json({ error: 'invalid', code: 'invalid' }, 400);
    return json(await saveVoiceSettings(member, parsed.data));
  });
