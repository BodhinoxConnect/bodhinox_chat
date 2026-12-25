// ca1-b: POST /api/internal/voice/knowledge, a background lookup in customer knowledge. Voice service only; checked by handleVoiceRequest.
import { handleVoiceRequest } from '@/lib/voice/internal-http';
import { searchKnowledge, knowledgeSchema } from '@/lib/voice/session';

export const runtime = 'nodejs';

export async function POST(request: Request) {
  return handleVoiceRequest({ request, route: 'knowledge', schema: knowledgeSchema, token: 'knowledge', work: ({ token, input }) => searchKnowledge(token, input) });
}
