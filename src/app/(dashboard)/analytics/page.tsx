'use client';

import { OverviewTab } from '@/components/analytics/insights/overview-tab';
import { WorkspaceFigures } from '@/components/analytics/insights/workspace-widgets';

/** Analytics overview: headline cards, trends, needs attention, channel split and busiest hours, then the figures that were on Home. */
export default function AnalyticsPage() {
  return (
    <>
      <OverviewTab />
      <WorkspaceFigures />
    </>
  );
}
