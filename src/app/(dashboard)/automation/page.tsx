import { Suspense } from 'react';
import { redirect } from 'next/navigation';
import { FlowList } from '@/components/flows/flow-list';
import { AUTOMATION_RULES_PATH, AUTOMATION_SEQUENCES_PATH } from '@/components/layout/sections';

// Automation › My Automations: every channel's flows in one list, as ManyChat lays it out.
// Rules and sequences have their own tabs; an old ?kind= link opens the right one.
export default async function AutomationPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const params = await searchParams;
  const kind = typeof params.kind === 'string' ? params.kind : null;
  const channel = params.channel === 'whatsapp' || params.channel === 'instagram' ? `?channel=${params.channel}` : '';
  if (kind === 'rule') redirect(`${AUTOMATION_RULES_PATH}${channel}`);
  if (kind === 'sequence') redirect(`${AUTOMATION_SEQUENCES_PATH}${channel}`);
  return (
    <Suspense>
      <FlowList channel="all" kind="flow" />
    </Suspense>
  );
}
