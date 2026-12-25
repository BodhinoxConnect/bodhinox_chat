// The voice service stores what was said and what happened, every few seconds (ca1-b, design 4.8).
import { handleVoiceRequest } from '@/lib/voice/internal-http';
import { storeTurns, turnsSchema } from '@/lib/voice/ingest';

export const runtime = 'nodejs';

export async function POST(request: Request) {
  return handleVoiceRequest({ request, route: 'turns', schema: turnsSchema, token: 'turns', work: ({ token, input }) => storeTurns(token, input) });
}
