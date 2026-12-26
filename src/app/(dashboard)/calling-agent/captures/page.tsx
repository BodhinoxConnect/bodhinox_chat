import { notFound } from 'next/navigation';

import { WaitingCaptures } from '@/components/voice/waiting-captures';
import { voiceAgentPublicEnabled, voiceCaptureEnabled } from '@/lib/voice/flag';

// Read the switches per request, never at build time.
export const dynamic = 'force-dynamic';

/** Contact fields heard in AI calls that wait for staff (ca2-a): not found while its switch or AI calls are off. */
export default function CapturesPage() {
  if (!(voiceCaptureEnabled() && voiceAgentPublicEnabled())) notFound();
  return <WaitingCaptures />;
}
