import { Suspense } from 'react';
import { FlowList } from '@/components/flows/flow-list';

// Automation › Sequences: every channel's drip sequences.
export default function AutomationSequencesPage() {
  return (
    <Suspense>
      <FlowList channel="all" kind="sequence" />
    </Suspense>
  );
}
