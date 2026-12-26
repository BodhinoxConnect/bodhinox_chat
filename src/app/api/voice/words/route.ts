// ca2-d the names the AI should hear and say correctly. 404 while VOICE_AGENT_ENABLED is off. Admin with voice.settings.
// GET  { words: [{ word, say: { 'hi-IN'?, 'te-IN'?, 'en-IN'? } }], version }; no settings row reads as an empty list.
// PUT  { words, version }, the whole list and the version last read; the same reply. 400 'invalid', or a VoiceWordCode with the index and field of the first bad entry;
//      402 'plan_required'; 409 'voice_not_set_up' before the first save of the settings, 'changed_elsewhere' when somebody else saved since. Audited: voice.words.updated, the number only.
import { z } from 'zod';

import { RATE_LIMITS } from '@/lib/rate-limit';
import { VOICE_LANGUAGES, VOICE_WORDS_MAX } from '@/lib/voice/config';
import { versionSchema } from '@/lib/voice/settings-version';
import { checkWords, getVoiceWords, saveVoiceWords } from '@/lib/voice/words';
import { json, voiceRoute } from '../_lib/guard';

export const runtime = 'nodejs';

const bodySchema = z.strictObject({
  words: z.array(z.strictObject({ word: z.string(), say: z.partialRecord(z.enum(VOICE_LANGUAGES), z.string()) })).max(VOICE_WORDS_MAX),
  version: versionSchema,
});

export const GET = (request: Request) => voiceRoute(request,
  { role: 'admin', permission: 'voice.settings', limit: { name: 'words-read', rule: { limit: 120, windowMs: 60_000 } } },
  async (member) => json(await getVoiceWords(member)));

export const PUT = (request: Request) => voiceRoute(request,
  { role: 'admin', permission: 'voice.settings', limit: { name: 'words', rule: RATE_LIMITS.adminAction } },
  async (member) => {
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return json({ error: 'invalid', code: 'invalid' }, 400);
    const { words, problems: [problem] } = checkWords(parsed.data.words);
    if (problem) return json({ error: problem.code, ...problem }, 400);
    const saved = await saveVoiceWords(member, words, parsed.data.version);
    return saved ? json(saved) : json({ error: 'voice_not_set_up', code: 'voice_not_set_up' }, 409);
  });
