// The voice service stores the call's totals so far, numbers only (ca1-b, design 4.9).
import { handleVoiceRequest } from '@/lib/voice/internal-http';
import { metricsSchema, storeMetrics } from '@/lib/voice/ingest';

export const runtime = 'nodejs';

export async function POST(request: Request) {
  return handleVoiceRequest({ request, route: 'metrics', schema: metricsSchema, token: 'metrics', work: ({ token, input }) => storeMetrics(token, input) });
}
