// Which stored report kinds may be built, downloaded and shared right now, by their feature switches.
import { customerTicketsEnabled } from '@/lib/customer-tickets/flag';
import { messageLogEnabled } from '@/lib/reports/message-log-config';
import { callingEnabled } from '@/lib/whatsapp/calling/flag';
import { kindAvailable, MESSAGE_LOG_KIND } from './report-kinds';

/** False for call_summary while calling is off, for ticket_summary while customer tickets are off and for message_log while the message log is off. */
export const runKindAvailable = (kind: string): boolean =>
  kindAvailable(kind, callingEnabled(), customerTicketsEnabled()) && (kind !== MESSAGE_LOG_KIND || messageLogEnabled());
