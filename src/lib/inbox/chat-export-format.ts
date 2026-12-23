// What a chat export file looks like (v3.0-f): one list of messages and calls as CSV, Excel or plain text. Pure, no
// database. Server only (the Excel writer is). With no calls, linesToCsv gives exactly conversationCsv's file. Headers
// and labels inside the files are English, as in that CSV. Phone numbers in the text are masked for a masked member.
import { XLSX_CONTENT_TYPE } from '@/lib/analytics/report-download';
import { csvCell } from '@/lib/audience/csv-cell';
import { toXlsx, xlsxSheetName } from '@/lib/reports/xlsx';
import { toZonedIso } from '@/lib/time/workspace-time';
import type { ChatExportFormat } from './chat-export-switch';
import { exportFileName, SENDER_LABEL, type ExportMessageRow } from './conversation-actions';
import { maskPhonesInText } from './masking';

export interface ChatExportLine {
  at: Date | string;
  kind: 'message' | 'call';
  from: string;
  sender: string;
  type: string;
  text: string;
  /** '', 'yes', or in a zip the file's path inside it. */
  attachment: string;
  status: string;
  /** '' unless the message was deleted. */
  deleted: string;
}

/** `attachment`: what to write for a message that has a file (default 'yes'). */
export function messageLine(row: ExportMessageRow, options: { mask: boolean; attachment?: string }): ChatExportLine {
  return {
    at: row.created_at,
    kind: 'message',
    from: SENDER_LABEL[row.sender_type] ?? row.sender_type,
    sender: row.sender_type === 'customer' ? '' : (row.sender_name ?? ''),
    type: row.content_type,
    text: (options.mask ? maskPhonesInText(row.content_text) : row.content_text) ?? '',
    attachment: row.media_url ? options.attachment ?? 'yes' : '',
    status: row.status ?? '',
    deleted: row.deleted_by_customer_at ? 'by customer' : row.deleted_in_phone_app_at ? 'in WhatsApp Business app' : '',
  };
}

export interface ExportCallRow {
  started_at: Date | string;
  direction: string;
  status: string;
  duration_seconds: number | null;
  outside_hours: boolean;
  answered_by_name: string | null;
}

const CALL_STATUS: Record<string, string> = { accepted: 'answered', completed: 'answered', missed: 'missed', rejected: 'rejected', failed: 'failed' };

function talkTime(seconds: number): string {
  const h = Math.floor(seconds / 3600), m = Math.floor((seconds % 3600) / 60), s = seconds % 60;
  return [h && `${h} h`, m && `${m} min`, (s || seconds === 0) && `${s} s`].filter(Boolean).join(' ');
}

/** One call: its time, how it ended and how long it lasted. Never a phone number. */
export function callLine(call: ExportCallRow): ChatExportLine {
  const inbound = call.direction === 'inbound';
  const status = CALL_STATUS[call.status] ?? 'not answered';
  return {
    at: call.started_at,
    kind: 'call',
    from: inbound ? 'Customer' : 'Team',
    sender: inbound ? '' : (call.answered_by_name ?? ''),
    type: 'call',
    text: [inbound ? 'Incoming call' : 'Outgoing call', status, call.duration_seconds === null ? '' : talkTime(call.duration_seconds),
      call.outside_hours ? 'outside calling hours' : ''].filter(Boolean).join(', '),
    attachment: '',
    status: '',
    deleted: '',
  };
}

const instant = (line: ChatExportLine) => new Date(line.at).getTime();

/** Two lists, each already in time order, as one; a message comes before a call of the same moment. */
export function mergeLines(messages: readonly ChatExportLine[], calls: readonly ChatExportLine[]): ChatExportLine[] {
  const out: ChatExportLine[] = [];
  let next = 0;
  for (const message of messages) {
    while (next < calls.length && instant(calls[next]) < instant(message)) out.push(calls[next++]);
    out.push(message);
  }
  return out.concat(calls.slice(next));
}

export const CHAT_EXPORT_HEADER = ['Time', 'From', 'Sender', 'Type', 'Text', 'Attachment', 'Status'] as const;
export const chatExportHeader = (showDeleted: boolean): string[] => [...CHAT_EXPORT_HEADER, ...(showDeleted ? ['Deleted'] : [])];

/** One line as the cells of a row, in header order. */
export function lineCells(line: ChatExportLine, options: { timeZone: string; showDeleted: boolean }): string[] {
  return [toZonedIso(line.at, options.timeZone), line.from, line.sender, line.type, line.text, line.attachment, line.status,
    ...(options.showDeleted ? [line.deleted] : [])];
}

export const truncatedNote = (limit: number) => `Only the latest ${limit} messages are included`;

/** Rows of cells as CSV text, each ending in CRLF. */
export function csvRows(rows: readonly (readonly string[])[]): string {
  return rows.map((row) => `${row.map(csvCell).join(',')}\r\n`).join('');
}

export interface ChatFileOptions {
  timeZone: string;
  showDeleted: boolean;
  /** Written last, when older messages were left out. */
  truncatedNote?: string;
}

export function linesToCsv(lines: readonly ChatExportLine[], options: ChatFileOptions): string {
  return csvRows([chatExportHeader(options.showDeleted), ...lines.map((line) => lineCells(line, options)),
    ...(options.truncatedNote ? [[options.truncatedNote]] : [])]);
}

export function cellsToXlsx(rows: string[][], options: Pick<ChatFileOptions, 'showDeleted' | 'truncatedNote'>): Promise<Uint8Array> {
  return toXlsx({
    name: xlsxSheetName('Chat'), columns: chatExportHeader(options.showDeleted),
    rows: options.truncatedNote ? [...rows, [options.truncatedNote]] : rows,
  });
}

export function linesToXlsx(lines: readonly ChatExportLine[], options: ChatFileOptions): Promise<Uint8Array> {
  return cellsToXlsx(lines.map((line) => lineCells(line, options)), options);
}

/** On one line, so a name cannot start a line of its own. */
const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

/** The first lines of a text file: whose chat, which days, which time zone. */
export function textHeader(options: { title: string; rangeLabel: string; timeZone: string }): string {
  return `${oneLine(options.title)}\nRange: ${options.rangeLabel}\nTime zone: ${options.timeZone}\n\n`;
}

/** Lines as plain text. The later lines of a message are indented, so its text can never look like another entry. */
export function textRows(lines: readonly ChatExportLine[], timeZone: string): string {
  return lines.map((line) => {
    const time = `[${toZonedIso(line.at, timeZone)}]`;
    if (line.kind === 'call') return `${time} Call: ${line.text}\n`;
    const file = !line.attachment ? '' : `<attachment: ${line.attachment === 'yes' ? line.type : line.attachment}>`;
    const body = [line.text.replace(/\r\n|[\r\u2028\u2029\u0085\v\f]/g, '\n').replace(/\n/g, '\n  '), file, line.deleted && `(deleted ${line.deleted})`]
      .filter(Boolean).join(' ');
    return `${time} ${line.from}${line.sender ? `: ${oneLine(line.sender)}` : ''}: ${body}\n`;
  }).join('');
}

export function linesToText(lines: readonly ChatExportLine[],
  options: { title: string; rangeLabel: string; timeZone: string; truncatedNote?: string }): string {
  return textHeader(options) + textRows(lines, options.timeZone) + (options.truncatedNote ? `${options.truncatedNote}\n` : '');
}

/** The title and range lines of a text file. */
export const chatTitle = (contactName: string | null) => `Chat with ${contactName?.trim() || 'customer'}`;
export function rangeLabel(from: string | null, to: string | null): string {
  if (!from && !to) return 'the whole chat';
  return from && to ? `${from} to ${to}` : from ? `from ${from}` : `until ${to}`;
}

export type ChatFileExtension = ChatExportFormat | 'zip';

/** The download name: the contact's name, as the CSV export builds it. */
export function chatExportFileName(contactName: string | null | undefined, format: ChatExportFormat, zip = false): string {
  return exportFileName(contactName).replace(/\.csv$/, `.${zip ? 'zip' : format}`);
}

const CONTENT_TYPES: Record<ChatFileExtension, string> = {
  csv: 'text/csv; charset=utf-8', txt: 'text/plain; charset=utf-8', xlsx: XLSX_CONTENT_TYPE, zip: 'application/zip',
};
export const chatExportContentType = (extension: ChatFileExtension): string => CONTENT_TYPES[extension];

const MEDIA_EXTENSION: Record<string, string> = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif',
  'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/ogg': 'ogg', 'audio/wav': 'wav', 'audio/webm': 'weba', 'audio/aac': 'aac', 'audio/opus': 'opus', 'audio/amr': 'amr',
  'video/mp4': 'mp4', 'video/webm': 'webm', 'video/3gpp': '3gp',
  'application/pdf': 'pdf', 'text/plain': 'txt', 'text/csv': 'csv', 'application/zip': 'zip',
  'application/msword': 'doc', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-excel': 'xls', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.ms-powerpoint': 'ppt', 'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
};

/**
 * A file's path inside the zip: "media/0001-photo.jpg". The extension follows the stored type, never the customer's
 * file name; the name is reduced to letters, digits and dashes, so it cannot leave the folder.
 */
export function safeMediaName(index: number, originalName: string | null, contentType: string): string {
  const stem = (originalName ?? '').replace(/\.[^./\\]*$/, '').normalize('NFKD').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').slice(0, 60).replace(/^-+|-+$/g, '');
  const type = contentType.split(';')[0].trim().toLowerCase();
  return `media/${String(index).padStart(4, '0')}-${stem || 'file'}.${Object.hasOwn(MEDIA_EXTENSION, type) ? MEDIA_EXTENSION[type] : 'bin'}`;
}
