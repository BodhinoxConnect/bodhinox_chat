import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatAvailable, isReportFormat, isReportKind, isRunKind, REPORT_KINDS, reportFormats, requestableKinds, shareRolesFor, storedFormat } from './report-kinds';
import { reportXlsxEnabled, runKindAvailable } from './report-switches';

afterEach(() => vi.unstubAllEnvs());

describe('the message log export kind', () => {
  it('is a stored kind only: never requested, scheduled or shared below admin', () => {
    expect(isRunKind('message_log')).toBe(true);
    expect(isReportKind('message_log')).toBe(false);
    expect([...requestableKinds(true), ...REPORT_KINDS]).not.toContain('message_log');
    expect(shareRolesFor('message_log')).toEqual([]);
  });

  it('follows MESSAGE_LOG_ENABLED and leaves the other kinds alone', () => {
    vi.stubEnv('MESSAGE_LOG_ENABLED', '');
    vi.stubEnv('WHATSAPP_CALLING_ENABLED', '');
    expect(['message_log', 'call_summary', 'campaign_daily'].map(runKindAvailable)).toEqual([false, false, true]);
    vi.stubEnv('MESSAGE_LOG_ENABLED', 'true');
    expect(['message_log', 'call_summary'].map(runKindAvailable)).toEqual([true, false]);
    vi.stubEnv('MESSAGE_LOG_ENABLED', '');
    vi.stubEnv('WHATSAPP_CALLING_ENABLED', 'true');
    expect(['message_log', 'call_summary'].map(runKindAvailable)).toEqual([false, true]);
  });

  it('ticket_summary follows CUSTOMER_TICKETS_ENABLED only (v2.2-e)', () => {
    vi.stubEnv('WHATSAPP_CALLING_ENABLED', 'true');
    for (const value of ['', '1']) {
      vi.stubEnv('CUSTOMER_TICKETS_ENABLED', value);
      expect(runKindAvailable('ticket_summary')).toBe(false);
    }
    vi.stubEnv('CUSTOMER_TICKETS_ENABLED', 'true');
    vi.stubEnv('WHATSAPP_CALLING_ENABLED', '');
    expect(['ticket_summary', 'call_summary'].map(runKindAvailable)).toEqual([true, false]);
    expect(requestableKinds(false)).not.toContain('ticket_summary');
    expect(requestableKinds(false, true)).toContain('ticket_summary');
    expect(shareRolesFor('ticket_summary')).toEqual(['admin']);
  });
});

describe('Excel files (v3.0-e)', () => {
  it('are on only for exactly true', () => {
    expect([undefined, '', '1', 'TRUE', 'true'].map((REPORT_XLSX_ENABLED) => reportXlsxEnabled({ REPORT_XLSX_ENABLED }))).toEqual([false, false, false, false, true]);
  });

  it('are offered only while on, but a stored xlsx run always keeps its format', () => {
    expect(reportFormats(false)).toEqual(['csv', 'pdf']);
    expect(reportFormats(true)).toEqual(['csv', 'pdf', 'xlsx']);
    expect([formatAvailable('xlsx', false), formatAvailable('xlsx', true), formatAvailable('pdf', false)]).toEqual([false, true, true]);
    expect([isReportFormat('xlsx'), isReportFormat('xls'), isReportFormat(null)]).toEqual([true, false, false]);
    expect(['xlsx', 'pdf', null, 'doc'].map(storedFormat)).toEqual(['xlsx', 'pdf', 'csv', 'csv']);
  });
});
