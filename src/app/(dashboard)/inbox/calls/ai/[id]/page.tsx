import { notFound } from 'next/navigation';

import { CallDetail } from '@/components/voice/call-detail';
import { voiceAgentEnabled, voiceAgentPublicEnabled } from '@/lib/voice/flag';

// Read the switch per request, never at build time.
export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** One AI call (ca1-e), opened from the Calls list: not found while either voice switch is off. */
export default async function AiCallPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!voiceAgentEnabled() || !voiceAgentPublicEnabled() || !UUID.test(id)) notFound();
  return <CallDetail key={id} callId={id} />;
}
