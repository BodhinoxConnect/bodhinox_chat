// ============================================================
// Import history (S8): one row per contact import, added to by each batch.
// Counts and the file's name only: no row content and no numbers. A run is
// found by the id its member's app made, so the same id sent by another
// member or workspace is another run. No status is stored: a run that a
// person stops never sends a last batch, so what it is now is read from its
// counts and the time of its newest batch.
// ============================================================

import { z } from 'zod';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { loadPhoneMask } from '@/lib/inbox/masking-apply';
import { maskPhone } from '@/lib/inbox/masking';
import { cleanFilename } from '@/lib/inbox/media-library';

export const IMPORT_SOURCES = ['csv', 'phone', 'website'] as const;
/** Without a new batch for this long, an unfinished run is no longer "running". */
export const IMPORT_QUIET_MINUTES = 10;
export const IMPORT_RUNS_MAX_LIMIT = 50;
/** Stricter than maskPhonesInText, which leaves digits that touch a letter or _, as in contacts_919876543210.csv. */
const NUMBER_IN_FILE_NAME = /\+?\d(?:[\s()._-]{0,2}\d){7,}/g;

/** What a batch says about its run (POST /api/contacts/import); all of it is optional. */
export const importRunFields = {
  /** Made by the client, the same for every batch of one file. */
  importId: z.string().uuid().optional(),
  /** 1, 2, 3, ... in the run; each number is counted once. */
  batch: z.number().int().min(1).max(1_000_000).optional(),
  fileName: z.string().trim().max(255).optional(),
  totalRows: z.number().int().min(1).max(10_000_000).optional(),
  source: z.enum(IMPORT_SOURCES).optional(),
};

export interface ImportBatchOfRun {
  importId?: string;
  batch?: number;
  fileName?: string;
  totalRows?: number;
  source?: (typeof IMPORT_SOURCES)[number];
}

/**
 * Adds one batch to its run, in the transaction that wrote its rows. A batch number not above the last one adds nothing;
 * the row lock of the upsert makes two copies of one batch take turns.
 */
export async function countImportBatch(tx: TenantTransaction, ctx: TenantContext, run: ImportBatchOfRun,
  counts: { imported: number; updated: number; skipped: number }): Promise<void> {
  if (!run.importId || !run.batch) return;
  await tx.$executeRaw`
    INSERT INTO contact_import_runs AS r (account_id, created_by, client_import_id, source, file_name, total_rows,
      imported, updated, skipped, last_batch)
    VALUES (${ctx.accountId}::uuid, ${ctx.userId}::uuid, ${run.importId}::uuid, ${run.source ?? 'csv'},
      ${run.fileName ? cleanFilename(run.fileName) : null}, ${run.totalRows ?? null},
      ${counts.imported}, ${counts.updated}, ${counts.skipped}, ${run.batch})
    ON CONFLICT (account_id, created_by, client_import_id) DO UPDATE SET
      imported=r.imported + EXCLUDED.imported, updated=r.updated + EXCLUDED.updated, skipped=r.skipped + EXCLUDED.skipped,
      last_batch=EXCLUDED.last_batch, last_batch_at=now()
    WHERE r.last_batch < EXCLUDED.last_batch`;
}

export interface ImportRun {
  id: string;
  created_at: string;
  finished_at: string | null;
  created_by: { id: string; name: string | null };
  source: string;
  file_name: string | null;
  /** The rows the file had to send; without that, the rows that came. */
  total: number;
  imported: number;
  updated: number;
  skipped: number;
  /** Rows of a run that is no longer running that never got in: refused, or not sent. */
  failed: number;
  status: 'running' | 'finished' | 'incomplete';
}

/** The workspace's imports, newest first (any member). A member who sees no numbers sees none in a file's name either. */
export async function listImportRuns(ctx: TenantContext, { offset, limit }: { offset: number; limit: number }): Promise<{ imports: ImportRun[]; total: number }> {
  return withTenant(ctx, async (tx) => {
    const mask = await loadPhoneMask(tx, ctx);
    const rows = await tx.$queryRaw<(Omit<ImportRun, 'created_at' | 'finished_at' | 'created_by' | 'failed' | 'status'> & {
      created_at: Date; last_batch_at: Date; created_by: string; name: string | null; quiet: boolean;
    })[]>`
      SELECT r.id::text, r.created_at, r.last_batch_at, r.created_by::text, p.full_name AS name, r.source, r.file_name,
        COALESCE(r.total_rows, r.imported + r.updated + r.skipped) AS total, r.imported, r.updated, r.skipped,
        r.last_batch_at < now() - make_interval(mins => ${IMPORT_QUIET_MINUTES}::int) AS quiet
      FROM contact_import_runs r
      LEFT JOIN LATERAL (SELECT full_name FROM profiles WHERE user_id=r.created_by LIMIT 1) p ON true
      WHERE r.account_id=${ctx.accountId}::uuid
      ORDER BY r.created_at DESC, r.id DESC LIMIT ${limit} OFFSET ${offset}`;
    const [{ n }] = await tx.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM contact_import_runs WHERE account_id=${ctx.accountId}::uuid`;
    return {
      total: n,
      imports: rows.map(({ last_batch_at, created_by, name, quiet, ...row }) => {
        const missing = row.total - row.imported - row.updated - row.skipped;
        const status = missing <= 0 ? 'finished' : quiet ? 'incomplete' : 'running';
        return {
          ...row,
          file_name: mask ? row.file_name?.replace(NUMBER_IN_FILE_NAME, maskPhone) ?? null : row.file_name,
          created_at: row.created_at.toISOString(),
          finished_at: status === 'finished' ? last_batch_at.toISOString() : null,
          created_by: { id: created_by, name },
          failed: status === 'incomplete' ? missing : 0,
          status,
        };
      }),
    };
  });
}
