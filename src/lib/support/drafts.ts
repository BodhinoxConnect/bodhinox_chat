// Unsent Khaga Support page notes (owner decision 4, plan §8): saved on the server per member, so
// they hold screenshots, follow the member across devices and survive sign-out. Private to their
// author: RLS lets nobody else read them, owners and admins included. At most 30 per member; a
// message takes them as annotations and deletes them in the same transaction (support.ts). Never
// sent to the SOP app. The retention sweep removes them after 30 days or when the member leaves.

import { Prisma } from '@prisma/client';
import { withTenant } from '@/lib/db/tenant';
import { deleteSupportObjects } from './objects';
import { SUPPORT_FILE_LIMITS } from './file-sniff';
import { cleanDetails, type AnnotationDetails } from './annotation-location';
import type { DraftInput, SupportElement, SupportRect, SupportViewport } from './support-input';
import { iso, SupportError, tenant, type SupportCtx } from './support';

export interface SupportDraftView {
  id: string;
  path: string;
  selector: string;
  element: SupportElement;
  note: string;
  rect: SupportRect | null;
  viewport: SupportViewport | null;
  screenshotId: string | null;
  /** The note's location fields (where, page state, recent errors, the member's report). */
  details: AnnotationDetails;
  createdAt: string;
  updatedAt: string;
}

interface DraftRow {
  id: string; path: string; selector: string; element: SupportElement; note: string; rect: SupportRect | null;
  viewport: SupportViewport | null; screenshot_id: string | null; details: unknown; created_at: Date; updated_at: Date;
}

const toDraft = (r: DraftRow): SupportDraftView => ({
  id: r.id, path: r.path, selector: r.selector, element: r.element, note: r.note, rect: r.rect, viewport: r.viewport,
  screenshotId: r.screenshot_id, details: r.details && typeof r.details === 'object' ? cleanDetails(r.details as Record<string, unknown>) : {},
  createdAt: iso(r.created_at), updatedAt: iso(r.updated_at),
});

const DRAFT_COLUMNS = Prisma.raw('id::text, path, selector, element, note, rect, viewport, screenshot_id::text, details, created_at, updated_at');

/** The caller's own page notes, oldest first. */
export async function listSupportDrafts(ctx: SupportCtx): Promise<SupportDraftView[]> {
  const rows = await withTenant(tenant(ctx), (tx) => tx.$queryRaw<DraftRow[]>`SELECT ${DRAFT_COLUMNS} FROM support_drafts
    WHERE account_id = ${ctx.accountId}::uuid AND user_id = ${ctx.userId}::uuid ORDER BY created_at, id`);
  return rows.map(toDraft);
}

/** A new page note; its screenshot must be the member's own draft screenshot. 409 draft_limit past 30. */
export async function createSupportDraft(ctx: SupportCtx, input: DraftInput): Promise<SupportDraftView> {
  return withTenant(tenant(ctx), async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`support-notes:${ctx.accountId}:${ctx.userId}`}, 0))`;
    const [count] = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM support_drafts
      WHERE account_id = ${ctx.accountId}::uuid AND user_id = ${ctx.userId}::uuid`;
    if ((count?.n ?? 0) >= SUPPORT_FILE_LIMITS.drafts) throw new SupportError('draft_limit');
    if (input.screenshotId) {
      const [shot] = await tx.$queryRaw<{ id: string }[]>`SELECT id::text FROM support_attachments
        WHERE account_id = ${ctx.accountId}::uuid AND id = ${input.screenshotId}::uuid AND user_id = ${ctx.userId}::uuid
          AND state = 'draft' AND kind = 'screenshot'`;
      if (!shot) throw new SupportError('invalid');
    }
    const [row] = await tx.$queryRaw<DraftRow[]>`INSERT INTO support_drafts(account_id, user_id, path, selector, element, note, rect,
        viewport, screenshot_id, details)
      VALUES (${ctx.accountId}::uuid, ${ctx.userId}::uuid, ${input.path}, ${input.selector}, ${JSON.stringify(input.element)}::jsonb,
        ${input.note}, ${input.rect ? JSON.stringify(input.rect) : null}::jsonb, ${input.viewport ? JSON.stringify(input.viewport) : null}::jsonb,
        ${input.screenshotId}::uuid, ${Object.keys(input.details).length ? JSON.stringify(input.details) : null}::jsonb)
      RETURNING ${DRAFT_COLUMNS}`;
    return toDraft(row);
  });
}

/** Edits a page note's text. 404 for anyone else's (RLS hides it). */
export async function updateSupportDraft(ctx: SupportCtx, id: string, note: string): Promise<SupportDraftView> {
  return withTenant(tenant(ctx), async (tx) => {
    const [row] = await tx.$queryRaw<DraftRow[]>`UPDATE support_drafts SET note = ${note}
      WHERE account_id = ${ctx.accountId}::uuid AND id = ${id}::uuid AND user_id = ${ctx.userId}::uuid RETURNING ${DRAFT_COLUMNS}`;
    if (!row) throw new SupportError('not_found');
    return toDraft(row);
  });
}

/** Deletes a page note and its screenshot (still a draft: an attached one stays with its message). */
export async function deleteSupportDraft(ctx: SupportCtx, id: string): Promise<void> {
  await withTenant(tenant(ctx), async (tx) => {
    const [draft] = await tx.$queryRaw<{ screenshot_id: string | null }[]>`SELECT screenshot_id::text FROM support_drafts
      WHERE account_id = ${ctx.accountId}::uuid AND id = ${id}::uuid AND user_id = ${ctx.userId}::uuid FOR UPDATE`;
    if (!draft) throw new SupportError('not_found');
    await tx.$executeRaw`DELETE FROM support_drafts WHERE account_id = ${ctx.accountId}::uuid AND id = ${id}::uuid`;
    if (!draft.screenshot_id) return;
    const [shot] = await tx.$queryRaw<{ object_key: string }[]>`SELECT object_key FROM support_attachments
      WHERE account_id = ${ctx.accountId}::uuid AND id = ${draft.screenshot_id}::uuid AND user_id = ${ctx.userId}::uuid
        AND state = 'draft' FOR UPDATE`;
    if (!shot) return;
    await deleteSupportObjects(ctx.accountId, [shot.object_key]);
    await tx.$executeRaw`DELETE FROM support_attachments WHERE account_id = ${ctx.accountId}::uuid AND id = ${draft.screenshot_id}::uuid`;
  });
}
