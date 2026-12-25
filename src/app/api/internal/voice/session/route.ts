// ca1-b: POST /api/internal/voice/session, the agent setup and start pack of one call. Voice service only; checked by handleVoiceRequest.
import { handleVoiceRequest } from '@/lib/voice/internal-http';
import { readSession, sessionSchema } from '@/lib/voice/session';

export const runtime = 'nodejs';

export async function POST(request: Request) {
  return handleVoiceRequest({ request, route: 'session', schema: sessionSchema, token: 'session', work: ({ token }) => readSession(token) });
}
