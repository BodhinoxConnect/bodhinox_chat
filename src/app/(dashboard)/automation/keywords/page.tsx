import { Suspense } from 'react';
import { KeywordList } from '@/components/automation/keyword-list';

// Automation › Keywords: every word that starts a flow or a rule, on both channels.
export default function AutomationKeywordsPage() {
  return (
    <Suspense>
      <KeywordList />
    </Suspense>
  );
}
