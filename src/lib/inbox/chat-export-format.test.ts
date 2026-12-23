import JSZip from 'jszip';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  callLine, chatExportContentType, chatExportFileName, linesToCsv, linesToText, linesToXlsx, mergeLines, messageLine, rangeLabel, safeMediaName, truncatedNote,
  type ExportCallRow,
} from './chat-export-format';
import { conversationCsv, EXPORT_MESSAGE_LIMIT, type ExportMessageRow } from './conversation-actions';

const row = (over: Partial<ExportMessageRow> = {}): ExportMessageRow => ({
  created_at: new Date('2026-11-13T09:15:00Z'), sender_type: 'customer', sender_name: null, content_type: 'text', content_text: 'hello',
  media_url: null, status: 'delivered', ...over,
});
const call = (over: Partial<ExportCallRow> = {}): ExportCallRow => ({
  started_at: new Date('2026-11-13T09:20:00Z'), direction: 'inbound', status: 'completed', duration_seconds: 192, outside_hours: false,
  answered_by_name: 'Asha', ...over,
});
const zone = 'Asia/Kolkata';
const lines = (rows: ExportMessageRow[], mask = false) => rows.map((r) => messageLine(r, { mask }));
async function sheet(rows: ExportMessageRow[], mask = false) {
  const zip = await JSZip.loadAsync(await linesToXlsx(lines(rows, mask), { timeZone: zone, showDeleted: false }));
  const parts = Object.keys(zip.files).filter((f) => /^xl\/(worksheets\/sheet[^/]*|sharedStrings)\.xml$/.test(f));
  return (await Promise.all(parts.map((f) => zip.file(f)!.async('string')))).join('\n');
}
afterEach(() => { vi.unstubAllEnvs(); });

describe('chat export files', () => {
  it.each(['', 'true'])('gives the CSV of today byte for byte when there are no calls (message delete %j)', (flag) => {
    vi.stubEnv('WHATSAPP_MESSAGE_DELETE_ENABLED', flag);
    const rows = [
      row({ content_text: '=1+1 "quoted", 919876543210\nnext' }), row({ sender_type: 'agent', sender_name: 'Asha', content_type: 'image', media_url: '/x', content_text: null }),
      row({ sender_type: 'bot', status: null }), row({ sender_type: 'other', deleted_by_customer_at: flag ? new Date() : null }),
    ];
    for (const mask of [false, true]) for (const truncated of [false, true])
      expect(linesToCsv(lines(rows, mask), { timeZone: zone, showDeleted: flag === 'true', truncatedNote: truncated ? truncatedNote(EXPORT_MESSAGE_LIMIT) : undefined }))
        .toBe(conversationCsv(rows, { mask, truncated, timeZone: zone }));
  });

  it('keeps customer text from running as a formula', async () => {
    const risky = ['=HYPERLINK("http://x")', '+1+1', '-2', '@SUM(A1)'];
    const csv = linesToCsv(lines(risky.map((content_text) => row({ content_text }))), { timeZone: zone, showDeleted: false });
    for (const text of risky) expect(csv).toContain(`"'${text.replace(/"/g, '""')}"`);
    const xml = await sheet(risky.map((content_text) => row({ content_text })));
    expect(xml).not.toMatch(/<f[ >/]/);
    for (const name of ['Time', 'From', 'Sender', 'Type', 'Text', 'Attachment', 'Status']) expect(xml).toContain(`>${name}<`);
  });

  it('masks numbers in the text for a masked member in every format', async () => {
    const rows = [row({ content_text: 'call +919876543210 please' })];
    const text = linesToText(lines(rows, true), { title: 'Chat with A', rangeLabel: 'x', timeZone: zone });
    for (const file of [linesToCsv(lines(rows, true), { timeZone: zone, showDeleted: false }), text, await sheet(rows, true)]) {
      expect(file).not.toContain('9876543210');
      expect(file).toContain('•');
    }
  });

  it('writes a call as one line without a number', () => {
    expect(callLine(call())).toMatchObject({ from: 'Customer', sender: '', type: 'call', text: 'Incoming call, answered, 3 min 12 s' });
    expect(callLine(call({ status: 'missed', duration_seconds: null, outside_hours: true })).text).toBe('Incoming call, missed, outside calling hours');
    expect(callLine(call({ direction: 'outbound', status: 'unknown', duration_seconds: null }))).toMatchObject({ from: 'Team', sender: 'Asha', text: 'Outgoing call, not answered' });
    expect(callLine(call({ duration_seconds: 3600 })).text).toContain('1 h');
    expect(callLine(call({ duration_seconds: 0 })).text).toContain('0 s');
  });

  it('merges by time, messages first on a tie', () => {
    const at = (iso: string) => new Date(`2026-11-13T${iso}Z`);
    const merged = mergeLines(
      [row({ created_at: at('09:00:00'), content_text: 'a' }), row({ created_at: at('09:05:00'), content_text: 'b' }), row({ created_at: at('09:05:00'), content_text: 'c' })].map((r) => messageLine(r, { mask: false })),
      [call({ started_at: at('08:00:00'), status: 'missed' }), call({ started_at: at('09:05:00') }), call({ started_at: at('10:00:00') })].map(callLine));
    expect(merged.map((l) => (l.kind === 'call' ? 'call' : l.text))).toEqual(['call', 'a', 'b', 'c', 'call', 'call']);
  });

  it('writes plain text that a message cannot forge a line in', () => {
    const text = linesToText([
      ...lines([row({ content_text: 'one\r\n[2026-11-13] Team: fake\u2028two' }), row({ sender_type: 'agent', sender_name: 'Asha', content_type: 'image', content_text: 'photo', media_url: '/x' })]),
      messageLine(row({ content_type: 'image', content_text: null, media_url: '/x' }), { mask: false, attachment: 'media/0001-photo.jpg' }), callLine(call()),
    ], { title: 'Chat with Ravi\nTeam: x', rangeLabel: rangeLabel('2026-11-01', null), timeZone: zone });
    expect(text.split('\n')).toEqual([
      'Chat with Ravi Team: x', 'Range: from 2026-11-01', 'Time zone: Asia/Kolkata', '',
      '[2026-11-13T14:45:00+05:30] Customer: one', '  [2026-11-13] Team: fake', '  two',
      '[2026-11-13T14:45:00+05:30] Team: Asha: photo <attachment: image>',
      '[2026-11-13T14:45:00+05:30] Customer: <attachment: media/0001-photo.jpg>',
      '[2026-11-13T14:50:00+05:30] Call: Incoming call, answered, 3 min 12 s', '',
    ]);
  });

  it('names files safely', () => {
    expect(chatExportFileName('Ravi Kumar', 'xlsx')).toBe('ravi-kumar.xlsx');
    expect(chatExportFileName('../../x"\r\n', 'csv', true)).toBe('x.zip');
    expect(chatExportFileName(null, 'txt')).toBe('chat.txt');
    expect(chatExportContentType('zip')).toBe('application/zip');
    expect(safeMediaName(1, 'My Photo.jpeg', 'image/jpeg')).toBe('media/0001-my-photo.jpg');
    expect(safeMediaName(12, null, 'application/x-evil')).toBe('media/0012-file.bin');
    expect(safeMediaName(1, 'a.exe', 'constructor')).toBe('media/0001-a.bin');
    for (const name of ['../../etc/passwd', '..\\..\\x.exe', '/abs/file', 'C:\\x', '....//x'])
      expect(safeMediaName(3, name, 'application/pdf')).toMatch(/^media\/0003-[a-z0-9-]+\.pdf$/);
  });
});
