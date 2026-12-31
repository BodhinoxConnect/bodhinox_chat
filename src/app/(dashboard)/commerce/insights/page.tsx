import { InsightsPanel } from "@/components/commerce/insights/insights-panel";
import { clickDetailsEnabled } from "@/lib/broadcasts/click-places";
import { shopAutomationResultsEnabled } from "@/lib/commerce/automation-results";

// Read the switches per request, never at build time.
export const dynamic = "force-dynamic";

export default function ShopReportsPage() {
  return <InsightsPanel automations={shopAutomationResultsEnabled()} checkoutLinks={clickDetailsEnabled()} />;
}
