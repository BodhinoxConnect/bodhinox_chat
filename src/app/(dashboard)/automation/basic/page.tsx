import { Suspense } from 'react';
import { RequestedChannelGate } from '@/components/channels/channel-gate';
import { AutomationBasics } from '@/components/automation/automation-basics';

// Automation › Basic: each channel's always-on replies (default reply, welcome, ice breakers...).
export default function AutomationBasicPage() {
  return (
    <Suspense>
      <RequestedChannelGate>
        <AutomationBasics />
      </RequestedChannelGate>
    </Suspense>
  );
}
