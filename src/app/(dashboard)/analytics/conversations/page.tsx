import { ConversationsTab } from '@/components/analytics/insights/conversations-tab';
import { InboxReports } from '@/components/analytics/insights/inbox-reports';
import { inboxReportsEnabled } from '@/lib/analytics/inbox-reports-config';

// Read the switch per request, never at build time.
export const dynamic = 'force-dynamic';

/** Analytics > Conversations. The inbox reports below it (backlog 318) only while INBOX_REPORTS_ENABLED is on. */
export default function AnalyticsConversationsPage() {
  return <><ConversationsTab />{inboxReportsEnabled() && <InboxReports />}</>;
}
