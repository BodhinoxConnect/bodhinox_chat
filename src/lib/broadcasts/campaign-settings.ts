// S11: the workspace's campaign choices (workspace_campaign_settings). Server only.
//   pause_on_category_change  pause the campaigns that use a template when Meta has moved it to another category
// Admins write it; no row means off. Read only while CAMPAIGN_CATEGORY_PAUSE_ENABLED is on (./category-pause-flag).
import { AuthError } from '@/lib/auth/errors';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';

export interface CampaignSettings {
  pause_on_category_change: boolean;
}

/** Validates a PUT /api/account/campaign-settings body. Pure. */
export function parseCampaignSettingsInput(body: unknown): CampaignSettings {
  const on = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  if (typeof on.pause_on_category_change !== 'boolean')
    throw new AuthError('pause_on_category_change must be true or false', 400, 'invalid_setting');
  return { pause_on_category_change: on.pause_on_category_change };
}

export async function readPauseOnCategoryChange(tx: TenantTransaction, accountId: string): Promise<boolean> {
  const [row] = await tx.$queryRaw<{ on: boolean }[]>`
    SELECT pause_on_category_change AS on FROM workspace_campaign_settings WHERE account_id=${accountId}::uuid`;
  return row?.on === true;
}

/** Members read the settings as themselves. */
export function loadCampaignSettings(tenant: TenantContext): Promise<CampaignSettings> {
  return withTenant(tenant, async (tx) => ({ pause_on_category_change: await readPauseOnCategoryChange(tx, tenant.accountId) }));
}

/** Saves the settings as the admin (RLS admin write) with one audit row. */
export function saveCampaignSettings(tenant: TenantContext, settings: CampaignSettings): Promise<CampaignSettings> {
  return withTenant(tenant, async (tx) => {
    await tx.$executeRaw`INSERT INTO workspace_campaign_settings(account_id, pause_on_category_change, updated_by)
      VALUES(${tenant.accountId}::uuid, ${settings.pause_on_category_change}, ${tenant.userId ?? null}::uuid)
      ON CONFLICT(account_id) DO UPDATE SET pause_on_category_change=EXCLUDED.pause_on_category_change, updated_by=EXCLUDED.updated_by`;
    await tx.$executeRaw`INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
      VALUES(${tenant.accountId}::uuid, ${tenant.userId ?? null}::uuid, 'campaigns.settings_updated', ${tenant.accountId}, ${JSON.stringify(settings)}::jsonb)`;
    return settings;
  });
}
