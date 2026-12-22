import { Suspense } from 'react';
import { RequestedChannelGate } from '@/components/channels/channel-gate';
import { FlowList } from '@/components/flows/flow-list';

// Automation › My Automations: every channel's flows in one list, as ManyChat lays it out.
// Rules and sequences have their own tabs; src/proxy.ts sends an old ?kind= link to the right one.
export default function AutomationPage() {
  return (
    <Suspense>
      <RequestedChannelGate>
        <FlowList channel="all" kind="flow" />
      </RequestedChannelGate>
    </Suspense>
  );
}
