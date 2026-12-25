import { withTenant, type TenantContext } from '@/lib/db/tenant';

/** v1.4-p: a workspace's sign-in security settings (account_security_settings). Read and written under RLS. */
export async function loadApproveNewDevices(tenant: TenantContext): Promise<boolean> {
  const rows = await withTenant(tenant, (tx) => tx.$queryRaw<{ on: boolean }[]>`
    SELECT approve_new_devices AS on FROM account_security_settings WHERE account_id=${tenant.accountId}::uuid`);
  return rows[0]?.on === true;
}

/** Owner only (the row policy refuses anyone else). Writes one audit row with the change. */
export async function saveApproveNewDevices(tenant: TenantContext, on: boolean): Promise<void> {
  await withTenant(tenant, async (tx) => {
    await tx.$executeRaw`INSERT INTO account_security_settings(account_id,approve_new_devices,updated_by)
      VALUES(${tenant.accountId}::uuid,${on},${tenant.userId ?? null}::uuid)
      ON CONFLICT(account_id) DO UPDATE SET approve_new_devices=EXCLUDED.approve_new_devices,updated_by=EXCLUDED.updated_by,updated_at=NOW()`;
    await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
      VALUES(${tenant.accountId}::uuid,${tenant.userId ?? null}::uuid,'account.security_settings_updated',${tenant.accountId},
        ${JSON.stringify({ approve_new_devices: on })}::jsonb)`;
  });
}
