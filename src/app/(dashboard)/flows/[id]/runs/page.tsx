import { failureSummaryEnabled } from "@/lib/automations/failure-summary-flag";
import { FlowRuns } from "./flow-runs";

/** A flow's run history. ?status=failed is the failure summary's link (v1.3-d); ignored while its switch is off. */
export default async function FlowRunsPage({ searchParams }: {
  searchParams: Promise<{ status?: string | string[] }>;
}) {
  const { status } = await searchParams;
  const failedOnly = failureSummaryEnabled() && status === "failed";
  // Keyed: opening the link from this same page starts the filter again.
  return <FlowRuns key={failedOnly ? "failed" : "all"} failedOnly={failedOnly} />;
}
