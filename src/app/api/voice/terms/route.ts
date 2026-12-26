// ca3-d1 the AI calling terms of the workspace. 404 unless VOICE_AGENT_ENABLED and VOICE_LINES_ENABLED are on. Needs voice.settings.
// GET (admin) -> { terms: { version, accepted_at } }. version is null while there is nothing to accept, accepted_at until an owner accepted it.
// POST (owner only) { version } -> { terms }. 409 'terms_changed' when that is not the version that counts now; 400 'invalid'.
// Audited: voice.terms.accepted.
import { z } from 'zod';

import { RATE_LIMITS } from '@/lib/rate-limit';
import { acceptVoiceTerms, getVoiceTerms } from '@/lib/voice/terms';
import { json, voiceRoute } from '../_lib/guard';

export const runtime = 'nodejs';

const bodySchema = z.strictObject({ version: z.string().min(1).max(40) });

export const GET = (request: Request) => voiceRoute(request,
  { role: 'admin', permission: 'voice.settings', lines: true, limit: { name: 'line-terms-read', rule: { limit: 120, windowMs: 60_000 } } },
  async (member) => json({ terms: await getVoiceTerms(member) }));

export const POST = (request: Request) => voiceRoute(request,
  { role: 'owner', permission: 'voice.settings', lines: true, limit: { name: 'line-terms', rule: RATE_LIMITS.adminAction } },
  async (member) => {
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return json({ error: 'invalid', code: 'invalid' }, 400);
    return json({ terms: await acceptVoiceTerms(member, parsed.data.version) });
  });
