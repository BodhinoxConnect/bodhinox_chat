import { Suspense } from 'react';
import { FlowList } from '@/components/flows/flow-list';
import { LeadRoutingCard } from '@/components/flows/preview/lead-routing-preview';

// Automation › Rules: every channel's rules ("When this happens, do these actions").
// P4 UI preview: the new-lead routing card above the list (sample settings, not saved).
export default function AutomationRulesPage() {
  return (
    <Suspense>
      <LeadRoutingCard />
      <FlowList channel="all" kind="rule" />
    </Suspense>
  );
}
