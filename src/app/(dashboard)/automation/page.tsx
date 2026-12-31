import { Suspense } from 'react';
import { RequestedChannelGate } from '@/components/channels/channel-gate';
import { FlowList } from '@/components/flows/flow-list';
import { flowFilesEnabled } from '@/lib/flows/extra-steps-flag';

// The switch is read per request, so this page is never prerendered with the build's value.
export const dynamic = 'force-dynamic';

// Automation › Automations: every channel's flows in one list, as ManyChat lays it out.
// Rules and sequences have their own tabs; src/proxy.ts sends an old ?kind= link to the right one.
export default function AutomationPage() {
  return (
    <Suspense>
      <RequestedChannelGate>
        <FlowList channel="all" kind="flow" files={flowFilesEnabled()} />
      </RequestedChannelGate>
    </Suspense>
  );
}
