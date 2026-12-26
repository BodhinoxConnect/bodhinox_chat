// Switch for the WhatsApp spend report (backlog 321): Analytics > Spend and its API on web; on the worker, reading Meta's figures in
// weeks, by number and up to one year back. Default off; exactly 'true' turns it on. Pure, no imports.

/** True only when WHATSAPP_SPEND_REPORT_ENABLED is exactly 'true'. */
export function whatsappSpendReportEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.WHATSAPP_SPEND_REPORT_ENABLED === 'true';
}

/** How long figures per number are kept (src/lib/jobs/data-retention.ts). */
export const NUMBER_COST_KEEP_MONTHS = 25;
