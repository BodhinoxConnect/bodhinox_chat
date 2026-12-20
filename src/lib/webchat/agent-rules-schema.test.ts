// v1.5-j migrations: one busy table locked per migration transaction (docs/deployment/railway.md). widget_agent_rules
// locks accounts, web_widgets and ai_agents through its foreign keys, so web_chat_sessions.last_page_url is added in
// its own migration, and the length check is validated in a third. Database behaviour is covered by
// agent-rules-store.integration.test.ts.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (name: string) =>
  readFileSync(join(process.cwd(), 'prisma', 'migrations', name, 'migration.sql'), 'utf8')
    .replace(/\r\n/g, '\n')
    .replace(/--[^\n]*/g, '');

describe('widget_agent_rules migrations (v1.5-j)', () => {
  it('creates widget_agent_rules without touching web_chat_sessions', () => {
    const sql = read('20270302100000_widget_agent_rules');
    expect(sql).toMatch(/CREATE TABLE widget_agent_rules/);
    expect(sql).not.toMatch(/web_chat_sessions/);
  });

  it('adds web_chat_sessions.last_page_url alone, in its own transaction, with a NOT VALID check', () => {
    const sql = read('20270302100010_web_chat_sessions_last_page_url');
    expect(sql.trim().startsWith("BEGIN;\nSET LOCAL lock_timeout = '5s';")).toBe(true);
    expect(sql.trim().endsWith('COMMIT;')).toBe(true);
    expect(sql).toMatch(/ALTER TABLE web_chat_sessions ADD COLUMN last_page_url text;/);
    expect(sql).toMatch(/web_chat_sessions_last_page_url_check[\s\S]*NOT VALID;/);
    const tables = new Set([...sql.matchAll(/\b(?:ALTER TABLE|REFERENCES|CREATE TABLE)\s+(\w+)/g)].map((m) => m[1]));
    expect([...tables]).toEqual(['web_chat_sessions']);
  });

  it('validates the check in a later migration', () => {
    expect(read('20270302100100_widget_agent_rules_validate'))
      .toMatch(/ALTER TABLE web_chat_sessions VALIDATE CONSTRAINT web_chat_sessions_last_page_url_check;/);
  });
});
