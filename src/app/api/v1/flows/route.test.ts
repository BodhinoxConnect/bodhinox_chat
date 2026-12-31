// GET /api/v1/flows with the key and the database mocked: the statement it runs, whose filter keeps flows that live inside their own chat out.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('@/lib/api/request-log', () => ({ withApiLog: (_route: string, handler: unknown) => handler }));
vi.mock('@/lib/auth/api-context', () => ({ requireApiKey: async () => ({ accountId: 'account-a' }) }));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({}), getPrisma: () => ({}) }));
vi.mock('@/lib/db/tenant', () => ({ withTenant: async (ctx: unknown, work: (tx: unknown) => unknown) =>
  work({ $queryRaw: (strings: TemplateStringsArray, ...values: unknown[]) => h.query(ctx, Prisma.sql(strings, ...values)) }) }));

import { Prisma } from '@prisma/client';
import { GET } from './route';

beforeEach(() => { h.query.mockReset().mockResolvedValue([]); });

describe('GET /api/v1/flows', () => {
  it.each(['', '?status=active'])('leaves website chat, Messenger and archived flows out (%s), inside the workspace', async (query) => {
    const response = await GET(new Request(`http://localhost/api/v1/flows${query}`));
    expect(response.status).toBe(200);
    expect(h.query).toHaveBeenCalledTimes(1);
    const [ctx, statement] = h.query.mock.calls[0] as [unknown, Prisma.Sql];
    expect(ctx).toMatchObject({ accountId: 'account-a' });
    const excluded = /channel_scope NOT IN \(([^)]*)\)/.exec(statement.sql)?.[1].split(',').map((name) => name.trim());
    expect(excluded).toEqual(["'webchat'", "'messenger'"]);
    expect(statement.sql).toContain('archived_at IS NULL');
  });
});
