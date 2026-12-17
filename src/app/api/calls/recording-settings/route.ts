// v2.0-e the workspace's call recording settings. 404 while WHATSAPP_CALL_RECORDING_ENABLED is off.
// GET /api/calls/recording-settings  admin with calls.settings: { settings, transcripts_available }.
// PUT { mode, retention_days, consent_confirmed, notice_enabled, notice_text, transcripts_enabled? }  the same admin; audited
//     (never the text). transcripts_enabled (v2.0-e2) is ignored while call transcripts cannot be made on this deployment.
//     400 { code: 'consent_required' } when recording is turned on and nobody has confirmed that customers are told;
//     400 { code: 'notice_text_required' | 'invalid' }.
import { z } from 'zod';

import { requireRole } from '@/lib/auth/account';
import { requirePermission } from '@/lib/auth/permissions';
import { assertMutation, requireSession } from '@/lib/auth/session';
import { tenantOf } from '@/lib/audience/http';
import { callRecordingEnabled } from '@/lib/calls/recording-flag';
import { MAX_RETENTION_DAYS, MIN_RETENTION_DAYS, NOTICE_TEXT_MAX, RECORDING_MODES } from '@/lib/calls/recording-limits';
import { getRecordingSettings, saveRecordingSettings } from '@/lib/calls/recordings';
import { callTranscriptsConfigured } from '@/lib/calls/transcript-flag';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { json, notFound } from '../_lib/guard';
import { recordingFailure } from '../_lib/recording';

export const runtime = 'nodejs';

const bodySchema = z.object({
  mode: z.enum(RECORDING_MODES),
  retention_days: z.number().int().min(MIN_RETENTION_DAYS).max(MAX_RETENTION_DAYS),
  consent_confirmed: z.boolean(),
  notice_enabled: z.boolean(),
  notice_text: z.string().trim().max(NOTICE_TEXT_MAX).nullable(),
  transcripts_enabled: z.boolean().optional(),
}).strict();

export async function GET() {
  if (!callRecordingEnabled()) return notFound();
  try {
    const ctx = await requireRole('admin');
    await requirePermission(tenantOf(ctx), 'calls.settings');
    return json({ settings: await getRecordingSettings(tenantOf(ctx)), transcripts_available: callTranscriptsConfigured() });
  } catch (error) {
    return recordingFailure(error);
  }
}

export async function PUT(request: Request) {
  if (!callRecordingEnabled()) return notFound();
  try {
    const ctx = await requireRole('admin');
    await assertMutation(request, await requireSession(request));
    await requirePermission(tenantOf(ctx), 'calls.settings');
    const limit = await checkRateLimit(`admin:callRecordingSettings:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return json({ error: 'invalid', code: 'invalid' }, 400);
    const available = callTranscriptsConfigured();
    const { transcripts_enabled: transcripts, ...input } = parsed.data;
    const settings = await saveRecordingSettings({ ...tenantOf(ctx), userId: ctx.userId },
      available && transcripts !== undefined ? { ...input, transcripts_enabled: transcripts } : input);
    return json({ settings, transcripts_available: available });
  } catch (error) {
    return recordingFailure(error);
  }
}
