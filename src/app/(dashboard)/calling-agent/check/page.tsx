import { notFound } from 'next/navigation';

import { CallChecks } from '@/components/voice/call-checks';
import { voiceAgentEnabled, voiceAgentPublicEnabled, voiceLinesEnabled } from '@/lib/voice/flag';

// Read the switches per request, never at build time.
export const dynamic = 'force-dynamic';

/** The weekly check sheet (ca3-f): not found while phone numbers or AI calls are off. */
export default function CheckPage() {
  if (!(voiceAgentEnabled() && voiceLinesEnabled() && voiceAgentPublicEnabled())) notFound();
  return <CallChecks />;
}
