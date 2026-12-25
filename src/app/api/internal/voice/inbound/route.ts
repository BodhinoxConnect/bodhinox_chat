// ca1-b: POST /api/internal/voice/inbound, a call from the phone network asks for a token. Voice service only; checked by handleVoiceRequest.
import { handleVoiceRequest } from '@/lib/voice/internal-http';
import { grantInbound, inboundSchema } from '@/lib/voice/inbound';

export const runtime = 'nodejs';

export async function POST(request: Request) {
  return handleVoiceRequest({ request, route: 'inbound', schema: inboundSchema, token: 'none', work: ({ input, receivedAt }) => grantInbound(input, receivedAt) });
}
