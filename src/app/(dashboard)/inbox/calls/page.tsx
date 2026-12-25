import { notFound } from 'next/navigation';

import { CallHistory } from '@/components/calls/call-history/call-history';
import { voiceAgentEnabled, voiceAgentPublicEnabled } from '@/lib/voice/flag';
import { callingEnabled } from '@/lib/whatsapp/calling/flag';

// Read the switches per request, never at build time.
export const dynamic = 'force-dynamic';

/**
 * Call history (v2.0-d), opened from the phone icon above the conversation list: not found while both WhatsApp calling and AI
 * calls (ca1-e) are off. Whether this workspace has AI calls is known only in the browser, so the list checks that itself.
 */
export default function CallHistoryPage() {
  if (!callingEnabled() && !(voiceAgentEnabled() && voiceAgentPublicEnabled())) notFound();
  return <CallHistory whatsapp={callingEnabled()} />;
}
