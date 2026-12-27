import { notFound } from 'next/navigation';

import { CallingHome } from '@/components/voice/calling-home';
import { voiceAgentEnabled, voiceAgentPublicEnabled, voiceCaptureEnabled, voiceLinesEnabled } from '@/lib/voice/flag';

// Read the switches per request, never at build time.
export const dynamic = 'force-dynamic';

/** Calling agent (left menu): not found while AI calls are off. CallingHome checks whether this workspace has them. */
export default function CallingAgentPage() {
  if (!(voiceAgentEnabled() && voiceAgentPublicEnabled())) notFound();
  return <CallingHome captures={voiceCaptureEnabled()} checks={voiceLinesEnabled()} />;
}
