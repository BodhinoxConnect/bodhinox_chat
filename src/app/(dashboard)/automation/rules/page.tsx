import { Suspense } from 'react';
import { FlowList } from '@/components/flows/flow-list';

// Automation › Rules: every channel's rules ("When this happens, do these actions").
export default function AutomationRulesPage() {
  return (
    <Suspense>
      <FlowList channel="all" kind="rule" />
    </Suspense>
  );
}
