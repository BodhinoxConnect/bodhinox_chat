// ca1-b: POST /api/internal/voice/claim, a call the app created swaps its single-use claim for a token. Voice service only; checked by handleVoiceRequest.
import { handleVoiceRequest } from '@/lib/voice/internal-http';
import { claimCall, claimSchema } from '@/lib/voice/inbound';

export const runtime = 'nodejs';

export async function POST(request: Request) {
  return handleVoiceRequest({ request, route: 'claim', schema: claimSchema, token: 'none', work: ({ input, receivedAt }) => claimCall(input, receivedAt) });
}
