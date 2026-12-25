/**
 * Renew an API key (v3.2-c): a new secret on the same key, with the old one working for another 24 hours,
 * or until the key's previous expiry date when that is sooner: a secret never outlives the date it was given.
 *
 * The caller's own role runs the update, so the admin-only write policy on api_keys applies. A key that is revoked,
 * expired, or in another workspace is not found: an expired secret can therefore never come back through the
 * previous-secret slot. A second renewal inside the 24 hours replaces only the newest secret; the oldest keeps its
 * original deadline, neither extended nor cut short. Only SHA-256 hashes are stored, and none is returned or logged.
 */
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { auditTx } from '@/lib/payments/ledger';
import { generateApiKey } from './keys';

export const GRACE_HOURS = 24;

interface RenewedRow {
  id: string;
  name: string;
  key_prefix: string;
  scopes: string[];
  last_used_at: Date | null;
  expires_at: Date | null;
  revoked_at: Date | null;
  created_at: Date;
  previous_key_expires_at: Date;
}

const iso = (value: Date | null) => value?.toISOString() ?? null;

/** Null when the caller has no such active key. `expiresInDays` null = the renewed key does not expire. */
export async function renewApiKey(
  tenant: { accountId: string; userId: string; role: NonNullable<TenantContext['role']> },
  keyId: string,
  expiresInDays: number | null
) {
  const { accountId, userId } = tenant;
  const { plaintext, hash, prefix } = generateApiKey();
  const row = await withTenant(tenant, async (tx) => {
    const [current] = await tx.$queryRaw<{ pending: boolean }[]>`
      SELECT (previous_key_hash IS NOT NULL AND previous_key_expires_at > now()) IS TRUE AS pending
      FROM api_keys WHERE account_id=${accountId}::uuid AND id=${keyId}::uuid FOR UPDATE`;
    if (!current) return null;
    const [renewed] = await tx.$queryRaw<RenewedRow[]>`
      WITH expiry AS (SELECT now() + make_interval(days => ${expiresInDays}::int) AS at)
      UPDATE api_keys SET
        previous_key_hash = CASE WHEN ${current.pending} THEN previous_key_hash ELSE key_hash END,
        previous_key_expires_at = CASE WHEN ${current.pending} THEN previous_key_expires_at
          -- expires_at is still the old date here; LEAST skips a NULL (no expiry).
          ELSE LEAST(now() + make_interval(hours => ${GRACE_HOURS}::int), expires_at) END,
        key_hash = ${hash}, key_prefix = ${prefix}, expires_at = expiry.at,
        -- The admin has just chosen a date this close: no reminder for it.
        expiry_reminded_for = CASE WHEN expiry.at <= now() + interval '7 days' THEN expiry.at END
      FROM expiry
      WHERE account_id=${accountId}::uuid AND id=${keyId}::uuid AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())
      RETURNING id::text AS id, name, key_prefix, scopes, last_used_at, expires_at, revoked_at, created_at, previous_key_expires_at`;
    if (!renewed) return null;
    await auditTx(tx, accountId, userId, 'api_key.renewed', keyId,
      { grace_hours: GRACE_HOURS, expires_in_days: expiresInDays, replaced_pending: current.pending });
    return renewed;
  });
  if (!row) return null;
  return {
    key: {
      ...row,
      last_used_at: iso(row.last_used_at),
      expires_at: iso(row.expires_at),
      revoked_at: iso(row.revoked_at),
      created_at: row.created_at.toISOString(),
      previous_key_expires_at: row.previous_key_expires_at.toISOString(),
    },
    plaintext,
  };
}
