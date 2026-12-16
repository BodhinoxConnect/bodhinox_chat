import { describe, expect, it, vi } from 'vitest';
import { AnalyticsInputError } from '@/lib/analytics/queries';
import { parseRange } from '@/lib/analytics/range';
import type { TenantTransaction } from '@/lib/db/tenant';
import { completeFromDay, leadRate, sourceKind, webchatReport, webchatReportCsv, webchatTotals, type WebchatReport } from './report';

const row = (key: string, sessions = 1) => ({ key, sessions, chats: 0, leads: 0 });
const report: WebchatReport = {
  totals: { sessions: 9, chats: 4, leads: 2, leadRate: 2 / 9, firstReplyMedianSeconds: 75, firstReplyAnswered: 3, firstReplyUnanswered: 1 },
  previous: null, series: [{ key: '2026-12-01', sessions: 9, chats: 4, leads: 2 }],
  countries: [row('IN', 8), row('')], devices: [row('mobile')], browsers: [row('chrome')],
  sources: [{ ...row('utm:=1+1'), kind: 'campaign' }, { ...row(''), kind: 'direct' }],
  pages: ['=HYPERLINK("x")', '+1-2', '-2', '@SUM', '\tx', '\rx', 'https://a.example/a,b"c'].map((key) => row(key)),
  completeFromDay: '2026-11-17',
};

describe('website chat report helpers', () => {
  it.each([
    ['', 'direct'], ['utm:newsletter', 'campaign'], ['utm:google.com', 'campaign'], ['google.com', 'search'], ['google.co.in', 'search'],
    ['duckduckgo.com', 'search'], ['search.yahoo.com', 'search'], ['uk.search.yahoo.com', 'search'],
    ['com.google.android.googlequicksearchbox', 'search'], ['com.google.android.gm', 'referral'], ['mail.google.com', 'referral'],
    ['docs.google.com', 'referral'], ['mail.yahoo.com', 'referral'], ['l.facebook.com', 'social'], ['instagram.com', 'social'], ['t.co', 'social'],
    ['x.com', 'social'], ['netflix.com', 'referral'], ['notgoogle.com', 'referral'], ['blog.example.com', 'referral'],
  ])('source %s is %s', (key, kind) => expect(sourceKind(key)).toBe(kind));

  it('has no lead rate without visits', () => {
    expect(leadRate(0, 0)).toBeNull();
    expect(leadRate(1, 4)).toBe(0.25);
  });

  it('is complete from the day after the 30-day deletion point, in the workspace time zone', () => {
    const now = new Date('2026-12-16T20:00:00Z');
    expect(completeFromDay('UTC', now)).toBe('2026-11-17');
    expect(completeFromDay('Asia/Kolkata', now)).toBe('2026-11-18');
  });

  it('refuses a malformed widget id before any query', async () => {
    const tx = { $queryRaw: vi.fn() } as unknown as TenantTransaction;
    const range = parseRange({ preset: '7d' }, 'UTC');
    await expect(webchatTotals(tx, 'a', range, { widgetId: "x' OR 1=1" })).rejects.toBeInstanceOf(AnalyticsInputError);
    await expect(webchatReport(tx, 'a', range, range, { widgetId: 'x' })).rejects.toBeInstanceOf(AnalyticsInputError);
    expect(tx.$queryRaw).not.toHaveBeenCalled();
  });

  it('writes CSV with a BOM, CRLF and no cell a spreadsheet would run', () => {
    const csv = webchatReportCsv(report);
    expect(csv.startsWith('\uFEFF"section","key","sessions","chats","leads","value"\r\n')).toBe(true);
    expect(csv.endsWith('\r\n')).toBe(true);
    for (const cell of [`"'=HYPERLINK(""x"")"`, `"'+1-2"`, `"'-2"`, `"'@SUM"`, `"'\tx"`, `"'\rx"`, `"https://a.example/a,b""c"`, '"utm:=1+1"'])
      expect(csv).toContain(`,${cell}`.replace(/^,/, cell.startsWith('"utm') ? '"source",' : '"page",'));
    expect(csv).not.toMatch(/(^|,|\n)"[=+\-@\t\r]/);
    expect(csv).toContain('"total","","9","4","2",""');
    expect(csv).toContain('"country","unknown","1"');
    expect(csv).toContain('"source","direct","1"');
    expect(csv).toContain('"first_reply","median_seconds","","","","75"');
    expect(csv).toContain('"first_reply","unanswered","","","","1"');
  });
});
