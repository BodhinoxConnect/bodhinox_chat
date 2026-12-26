// ca2-b: POST /api/internal/voice/actions/<name>, one action of an AI agent during its call. Voice service only; checked by
// handleVoiceRequest, over the path of the registry's own name. 404 while VOICE_ACTIONS_ENABLED is off and for an unknown name.
import { NextResponse } from 'next/server';
import { voicePath } from '@/lib/voice/internal-auth';
import { isVoiceActionName } from '@/lib/voice/actions/registry';
import { actionSchema, runVoiceAction } from '@/lib/voice/actions/run';
import { voiceActionsEnabled } from '@/lib/voice/flag';
import { handleVoiceRequest } from '@/lib/voice/internal-http';

export const runtime = 'nodejs';

export async function POST(request: Request, { params }: { params: Promise<{ name: string }> }) {
  const { name } = await params;
  if (!voiceActionsEnabled() || !isVoiceActionName(name)) {
    return NextResponse.json({ error: 'not_found' }, { status: 404, headers: { 'Cache-Control': 'no-store' } });
  }
  return handleVoiceRequest({
    request, route: 'actions', path: `${voicePath('actions')}/${name}`, schema: actionSchema(name), token: 'actions',
    work: ({ token, input }) => runVoiceAction(token, name, input),
  });
}
