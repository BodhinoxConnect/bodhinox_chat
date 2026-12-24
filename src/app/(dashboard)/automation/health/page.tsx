import { notFound } from 'next/navigation';

import { HealthPanel } from '@/components/automation/health/health-panel';
import { automationDoctorEnabled } from '@/lib/automations/doctor/flag';

// The switch is read per request, so this page is never prerendered with the build's value.
export const dynamic = 'force-dynamic';

/** Automation health (v1.5-k): problems the daily check found in live flows, rules and sequences. */
export default function AutomationHealthPage() {
  if (!automationDoctorEnabled()) notFound();
  return <HealthPanel />;
}
