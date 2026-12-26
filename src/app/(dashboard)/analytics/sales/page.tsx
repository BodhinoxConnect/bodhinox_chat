import { notFound } from 'next/navigation';

import { SalesTab } from '@/components/analytics/insights/sales-tab';
import { NoAccess } from '@/components/auth/no-access';
import { AreaScope } from '@/hooks/use-area';
import { salesReportsEnabled } from '@/lib/analytics/sales-config';

// Read the switch per request, never at build time.
export const dynamic = 'force-dynamic';

/** Analytics > Sales (backlog 319): not found while SALES_REPORTS_ENABLED is off. A custom role needs Reports and Deals. */
export default function AnalyticsSalesPage() {
  if (!salesReportsEnabled()) notFound();
  return <AreaScope area="deals" fallback={<NoAccess />}><SalesTab /></AreaScope>;
}
