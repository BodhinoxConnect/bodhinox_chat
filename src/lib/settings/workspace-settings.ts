/**
 * Settings › Workspace: the workspace name, default language and region format (accounts).
 * Time zone and working hours stay in workspace_inbox_settings and are saved
 * through /api/inbox/settings; this module never duplicates them.
 *
 * Any member reads; owners and admins write (RLS: accounts.tenant_update needs
 * admin). Every change is audited as settings.workspace with field names only.
 */
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { effectiveRegion, isRegionFormat, regionFormatEnabled, type RegionFormat } from '@/lib/format/region';
import { isAppLocale, type AppLocale } from '@/lib/i18n/locales';
import { normalizeSlug, slugProblem } from '@/lib/account/slug';
import { dataError } from '@/lib/data/errors';

export const WORKSPACE_NAME_MAX = 80;

export interface WorkspaceSettings {
  name: string;
  default_language: AppLocale | null;
  /** How dates and numbers are written (v1.1-q); null follows the language. Always null while REGION_FORMAT_ENABLED is off. */
  region_format: RegionFormat | null;
  /** The workspace link name (/w/<slug>); null only for a workspace created before link names. */
  slug: string | null;
}

export class WorkspaceSettingsError extends Error {
  constructor(public readonly code: 'name_required' | 'name_too_long' | 'invalid_language' | 'invalid_region' | 'invalid_body' | 'invalid_slug' | 'reserved_slug' | 'slug_taken') {
    super(code);
    this.name = 'WorkspaceSettingsError';
  }
}

/** Validate a PUT body: { name?, default_language?, region_format?, slug? }; unknown keys are rejected. */
export function parseWorkspaceUpdate(body: unknown): Partial<WorkspaceSettings> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new WorkspaceSettingsError('invalid_body');
  const { name, default_language, region_format, slug, ...rest } = body as Record<string, unknown>;
  if (Object.keys(rest).length || [name, default_language, region_format, slug].every((value) => value === undefined)) throw new WorkspaceSettingsError('invalid_body');
  const update: Partial<WorkspaceSettings> = {};
  if (name !== undefined) {
    if (typeof name !== 'string' || !name.trim()) throw new WorkspaceSettingsError('name_required');
    const trimmed = name.trim();
    if (trimmed.length > WORKSPACE_NAME_MAX) throw new WorkspaceSettingsError('name_too_long');
    update.name = trimmed;
  }
  if (default_language !== undefined) {
    if (default_language !== null && !isAppLocale(default_language)) throw new WorkspaceSettingsError('invalid_language');
    update.default_language = default_language;
  }
  if (region_format !== undefined) {
    if (!regionFormatEnabled() || (region_format !== null && !isRegionFormat(region_format))) throw new WorkspaceSettingsError('invalid_region');
    update.region_format = region_format;
  }
  if (slug !== undefined) {
    const normalized = normalizeSlug(slug);
    const problem = normalized === null ? 'invalid_slug' : slugProblem(normalized);
    if (problem) throw new WorkspaceSettingsError(problem);
    update.slug = normalized;
  }
  return update;
}

type Row = { name: string; default_language: string | null; region_format: string | null; slug: string | null };
const toSettings = (row: Row): WorkspaceSettings => ({
  name: row.name,
  default_language: isAppLocale(row.default_language) ? row.default_language : null,
  region_format: effectiveRegion(null, row.region_format),
  slug: row.slug ?? null,
});

export async function getWorkspaceSettings(tenant: TenantContext): Promise<WorkspaceSettings> {
  const rows = await withTenant(tenant, (tx) => tx.$queryRaw<Row[]>`
    SELECT name, default_language, region_format, slug FROM accounts WHERE id=${tenant.accountId}::uuid`);
  if (!rows[0]) throw new Error('Workspace not found');
  return toSettings(rows[0]);
}

/** Saves the update; a link name another workspace has is refused (slug_taken), and a change is audited. */
export async function saveWorkspaceSettings(tenant: TenantContext, update: Partial<WorkspaceSettings>): Promise<WorkspaceSettings> {
  const slugGiven = update.slug !== undefined;
  try {
    return await withTenant(tenant, async (tx) => {
      const before = slugGiven
        ? ((await tx.$queryRaw<{ slug: string | null }[]>`SELECT slug FROM accounts WHERE id=${tenant.accountId}::uuid FOR UPDATE`)[0]?.slug ?? null)
        : null;
      const rows = await tx.$queryRaw<Row[]>`
        UPDATE accounts SET
          name = CASE WHEN ${update.name !== undefined} THEN ${update.name ?? ''} ELSE name END,
          default_language = CASE WHEN ${update.default_language !== undefined} THEN ${update.default_language ?? null}::text ELSE default_language END,
          region_format = CASE WHEN ${update.region_format !== undefined} THEN ${update.region_format ?? null}::text ELSE region_format END,
          slug = CASE WHEN ${slugGiven} THEN ${update.slug ?? null}::text ELSE slug END,
          updated_at = now()
        WHERE id=${tenant.accountId}::uuid
        RETURNING name, default_language, region_format, slug`;
      if (!rows[0]) throw new Error('Workspace not updated');
      await tx.$executeRaw`
        INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
        VALUES(${tenant.accountId}::uuid,${tenant.userId ?? null}::uuid,'settings.workspace',${tenant.accountId},
          ${JSON.stringify({ name_changed: update.name !== undefined, language_changed: update.default_language !== undefined, ...(update.region_format !== undefined ? { region_changed: true } : {}) })}::jsonb)`;
      // The old link stops working at once (no redirect history), so the change is audited with both names.
      if (slugGiven && before !== rows[0].slug)
        await tx.$executeRaw`
          INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
          VALUES(${tenant.accountId}::uuid,${tenant.userId ?? null}::uuid,'workspace.slug_changed',${tenant.accountId},
            ${JSON.stringify({ old_slug: before, new_slug: rows[0].slug })}::jsonb)`;
      return toSettings(rows[0]);
    });
  } catch (error) {
    if (slugGiven && dataError(error).code === '23505') throw new WorkspaceSettingsError('slug_taken');
    throw error;
  }
}