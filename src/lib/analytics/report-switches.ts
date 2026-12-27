// Which stored report kinds may be built, downloaded and shared right now, and whether Excel files may be made, by their feature switches.
import { customerTicketsEnabled } from '@/lib/customer-tickets/flag';
import { messageLogEnabled } from '@/lib/reports/message-log-config';
import { callingEnabled } from '@/lib/whatsapp/calling/flag';
import { kindAvailable, MESSAGE_LOG_KIND } from './report-kinds';

/** False for call_summary while calling is off, for ticket_summary while customer tickets are off and for message_log while the message log is off. */
export const runKindAvailable = (kind: string): boolean =>
  kindAvailable(kind, callingEnabled(), customerTicketsEnabled()) && (kind !== MESSAGE_LOG_KIND || messageLogEnabled());

/** v3.0-e: Excel report files and "Download picture" on chart cards. Exactly 'true' turns them on (worker first, then web). */
export const reportXlsxEnabled = (env: Record<string, string | undefined> = process.env): boolean =>
  env.REPORT_XLSX_ENABLED === 'true';

/** Two versions of a flow side by side, a goal and the download (backlog 316, FLOW_REPORTS_ENABLED, web only): Analytics > Campaigns. */
export function flowReportsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.FLOW_REPORTS_ENABLED === 'true';
}

/** Where a template was sent from, what was not delivered, the cost estimate and templates side by side (backlog 327, TEMPLATE_REPORTS_ENABLED, web only): the template window. */
export function templateReportsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.TEMPLATE_REPORTS_ENABLED === 'true';
}

/** How long the pause history is kept (data-retention.ts); the card says since when it is known. */
export const CAMPAIGN_HISTORY_DAYS = 400;

/** Pause history, reactions and opt-outs of a campaign, lines per A/B version in its download, and messages outside campaigns by tag (backlog 312, CAMPAIGN_REPORTS_ENABLED, web only). */
export function campaignReportsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.CAMPAIGN_REPORTS_ENABLED === 'true';
}
