// The voice service reports the end of a call, and later its recording (ca1-b, design 4.11).
import { handleVoiceRequest } from '@/lib/voice/internal-http';
import { finishCall, finishSchema } from '@/lib/voice/ingest';

export const runtime = 'nodejs';

export async function POST(request: Request) {
  return handleVoiceRequest({ request, route: 'finish', schema: finishSchema, token: 'finish', work: ({ token, input }) => finishCall(token, input) });
}
