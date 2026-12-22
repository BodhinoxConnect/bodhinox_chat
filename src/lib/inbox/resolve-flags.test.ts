import { describe, expect, it } from 'vitest';
import { archivedSql, inboxArchiveEnabled, resolveHandbackEnabled, resolveSummaryEnabled } from './resolve-flags';

describe('v3.0-a switches', () => {
  it.each([
    ['RESOLVE_HANDBACK_ENABLED', resolveHandbackEnabled],
    ['RESOLVE_SUMMARY_ENABLED', resolveSummaryEnabled],
    ['INBOX_ARCHIVE_ENABLED', inboxArchiveEnabled],
  ] as const)('%s is on only for exactly "true"', (name, enabled) => {
    expect(enabled({ [name]: 'true' })).toBe(true);
    for (const value of [undefined, '', 'TRUE', '1', 'yes', ' true']) expect(enabled({ [name]: value })).toBe(false);
  });

  it('archivedSql: set, closed and not older than the resolve; only a plain alias', () => {
    const { sql } = archivedSql('c');
    expect(sql).toContain('c.archived_at IS NOT NULL');
    expect(sql).toContain("c.status = 'closed'");
    expect(sql).toContain("c.archived_at >= COALESCE(c.resolved_at, '-infinity'::timestamptz)");
    for (const alias of ['c; DROP TABLE x', 'C', '', 'c.x']) expect(() => archivedSql(alias)).toThrow('Invalid SQL alias');
  });
});
