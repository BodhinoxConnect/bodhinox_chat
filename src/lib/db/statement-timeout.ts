/** Whether PostgreSQL stopped the query at the transaction's statement_timeout (57014, also wrapped by Prisma). */
export function isStatementTimeout(error: unknown): boolean {
  const e = error as { code?: unknown; meta?: { code?: unknown }; message?: unknown };
  return e?.code === '57014' || e?.meta?.code === '57014'
    || (typeof e?.message === 'string' && e.message.includes('statement timeout'));
}
