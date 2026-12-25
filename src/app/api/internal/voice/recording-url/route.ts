// The voice service asks for the upload address of its call's one recording (ca1-b, design 4.10).
import { handleVoiceRequest } from '@/lib/voice/internal-http';
import { createRecordingUpload, recordingUrlSchema } from '@/lib/voice/recording-upload';

export const runtime = 'nodejs';

export async function POST(request: Request) {
  return handleVoiceRequest({ request, route: 'recording-url', schema: recordingUrlSchema, token: 'recording', work: ({ token, input }) => createRecordingUpload(token, input) });
}
