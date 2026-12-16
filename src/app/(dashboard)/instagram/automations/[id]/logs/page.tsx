import { AutomationLogs } from '@/components/automations/automation-logs';

// A Instagram automation's run log (one of the other channel is sent to its own section).
export default async function InstagramAutomationLogsPage({ params, searchParams }: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ status?: string | string[] }>;
}) {
  const { id } = await params;
  // ?status=failed is the failure summary's link.
  const { status } = await searchParams;
  return <AutomationLogs id={id} channel="instagram" failedOnly={status === 'failed'} />;
}
