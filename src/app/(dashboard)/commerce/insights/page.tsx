import { InsightsPanel } from "@/components/commerce/insights/insights-panel";
import { shopAutomationResultsEnabled } from "@/lib/commerce/automation-results";

// Read the switch per request, never at build time.
export const dynamic = "force-dynamic";

export default function ShopReportsPage() {
  return <InsightsPanel automations={shopAutomationResultsEnabled()} />;
}
