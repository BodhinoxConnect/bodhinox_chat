// ca1-e browser test calls (design 3.8). 404 while VOICE_AGENT_ENABLED is off, before the session is read.
// GET   agent and up with voice.use: { available } - false while a LiveKit setting is missing; the test button is then hidden.
// POST  { agent_id } agent and up with voice.use, 10 an hour per member: 201 { call_id, url, token, expires_in,
//       max_call_seconds } | 400 invalid | 409 ai_off | line_off | no_agent | plan_off | workspace_suspended |
//       409 test_running { call_id } | 429 test_limit | 502 dispatch_failed | 503 not_configured.
//       The token joins one LiveKit room with the microphone only. The claim of the voice service is never in a reply.
import { z } from 'zod';

import { startTestCall, TEST_CALL_ACTION_LIMIT, TEST_CALL_START_LIMIT, TestCallError, testCallsConfigured } from '@/lib/voice/test-call';
import { json, voiceRoute } from '../_lib/guard';

export const runtime = 'nodejs';

const startSchema = z.strictObject({ agent_id: z.uuid() });

export function GET(request: Request) {
  return voiceRoute(request, { role: 'agent', permission: 'voice.use', limit: { name: 'test-call-status', rule: TEST_CALL_ACTION_LIMIT } },
    async () => json({ available: testCallsConfigured() }));
}

export function POST(request: Request) {
  return voiceRoute(request, { role: 'agent', permission: 'voice.use', limit: { name: 'test-call', rule: TEST_CALL_START_LIMIT } }, async (member) => {
    const parsed = startSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return json({ error: 'invalid', code: 'invalid' }, 400);
    try {
      return json(await startTestCall(member, parsed.data.agent_id.toLowerCase()), 201);
    } catch (error) {
      // The member's own open test, so the panel can offer to end it. Every other refusal goes to the shared handler.
      if (error instanceof TestCallError && error.code === 'test_running') {
        return json({ error: error.code, code: error.code, call_id: error.callId }, error.status);
      }
      throw error;
    }
  });
}
