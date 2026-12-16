import { AutomationLogs } from '@/components/automations/automation-logs';
import { failureSummaryEnabled } from '@/lib/automations/failure-summary-flag';

// A WhatsApp automation's run log (one of the other channel is sent to its own section).
export default async function WhatsAppAutomationLogsPage({ params, searchParams }: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ status?: string | string[] }>;
}) {
  const { id } = await params;
  // ?status=failed is the failure summary's link; ignored while its switch is off.
  const { status } = await searchParams;
  const failedOnly = failureSummaryEnabled() && status === 'failed';
  // Keyed: opening the link from this same page starts the filter again.
  return <AutomationLogs key={failedOnly ? 'failed' : 'all'} id={id} channel="whatsapp" failedOnly={failedOnly} />;
}
