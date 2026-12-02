// Instagram API with Unified Login migration inventory: the kind check gains
// 'unified' on top of every existing kind, both replaced checks and the new id
// check are added NOT VALID and validated in the later file, the app role gets
// the two new non-secret columns only, and schema-inventory.json lists them.
// The database behaviour is covered by unified-login.integration.test.ts.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import inventory from '../../../prisma/schema-inventory.json';
import checksums from '../../../prisma/migration-checksums.json';
import { INSTAGRAM_CONNECTION_KINDS } from '@/types';

const ADD = '20261214000000_instagram_unified_login';
const VALIDATE = '20261214000100_instagram_unified_login_validate';
const sql = (name: string) => readFileSync(join(process.cwd(), 'prisma', 'migrations', name, 'migration.sql'), 'utf8')
  .replace(/--[^\n]*/g, '');

describe('Unified Login migration', () => {
  it('widens the kind check to every shared kind, unified included', () => {
    const match = /connection_kind IN \(([^)]*)\)/.exec(sql(ADD));
    expect([...(match?.[1] ?? '').matchAll(/'([a-z_]+)'/g)].map((m) => m[1])).toEqual([...INSTAGRAM_CONNECTION_KINDS]);
    expect(INSTAGRAM_CONNECTION_KINDS).toContain('unified');
  });

  it('lets a unified row hold a Page id or none, and keeps the older kinds as they were', () => {
    const text = sql(ADD);
    expect(text).toContain("(connection_kind = 'facebook_page' AND COALESCE(facebook_page_id ~ '^\\d{1,32}$', false))");
    expect(text).toContain("(connection_kind = 'instagram_login' AND facebook_page_id IS NULL)");
    expect(text).toContain("(connection_kind = 'unified' AND (facebook_page_id IS NULL OR facebook_page_id ~ '^\\d{1,32}$'))");
  });

  it('validates each check it adds NOT VALID in the later file, with recorded checksums', () => {
    const added = [...sql(ADD).matchAll(/ADD CONSTRAINT (\w+)[\s\S]*?NOT VALID/g)].map((m) => m[1]).sort();
    const validated = [...sql(VALIDATE).matchAll(/VALIDATE CONSTRAINT (\w+)/g)].map((m) => m[1]).sort();
    expect(added).toEqual(validated);
    expect(added).toHaveLength(3);
    for (const name of [ADD, VALIDATE]) expect((checksums as Record<string, string>)[name]).toMatch(/^[0-9a-f]{64}$/);
  });

  it('grants the app role the new non-secret columns only', () => {
    const text = sql(ADD);
    expect(text).toMatch(/GRANT SELECT \(client_business_id, config_id\) ON instagram_accounts TO bodhinox_app;/);
    expect(text).not.toMatch(/access_token/);
  });

  it('records the new columns in schema-inventory.json', () => {
    const table = (inventory.tables as Record<string, { name: string; nullable: boolean }[]>).instagram_accounts;
    for (const column of ['client_business_id', 'config_id'])
      expect(table.find((c) => c.name === column)).toMatchObject({ name: column, nullable: true });
  });
});
