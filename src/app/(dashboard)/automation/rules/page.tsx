import { Suspense } from 'react';
import { FlowList } from '@/components/flows/flow-list';
import { LeadRoutingCard } from '@/components/flows/preview/lead-routing-preview';

// Automation › Rules: every channel's rules ("When this happens, do these actions").
// P4 UI preview: the new-lead routing card (sample settings, not saved, with the Preview pill) sits above
// the rows inside the list; it gives way to the rules-moving banner, so one banner shows at a time.
export default function AutomationRulesPage() {
  return (
    <Suspense>
      <FlowList channel="all" kind="rule" aside={<LeadRoutingCard className="mb-3" />} />
    </Suspense>
  );
}
