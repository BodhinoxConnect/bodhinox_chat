// v1.1-i: consent history and the workspace's opt-out strength. Server only.
//
// contact_consent_events is written by the triggers on contacts (20270213100000, newest function 20270416100800), never from here: one row per real
// change, whichever path made it. A path that knows how the consent changed says so with withConsentSource; the
// WhatsApp keyword path needs nothing, the trigger reads the contact's own source column.
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { messengerEnabled } from '@/lib/messenger/config';
import { OPT_OUT_BLOCKS, type OptOutBlocks } from './consent';

export { consentStatusV2Enabled } from './consent-status-flag';

export const CONSENT_SOURCES = ['keyword', 'agent', 'api', 'import', 'form', 'flow', 'bulk', 'system', 'popup'] as const;
export type ConsentSource = (typeof CONSENT_SOURCES)[number];

/** Runs `fn` with the history source of every consent change it makes, in the caller's transaction. */
export async function withConsentSource<T>(tx: TenantTransaction, source: ConsentSource, fn: () => Promise<T>): Promise<T> {
  await setConsentSource(tx, source);
  const result = await fn();
  // Not in a finally: a failed statement has already aborted the transaction, and the setting ends with it.
  await tx.$queryRaw`SELECT set_config('app.consent_source', '', true)`;
  return result;
}

/** The source for the rest of the caller's transaction. */
export async function setConsentSource(tx: TenantTransaction, source: ConsentSource): Promise<void> {
  await tx.$queryRaw`SELECT set_config('app.consent_source', ${source}, true)`;
}

export interface ConsentEvent {
  id: string;
  channel: 'whatsapp' | 'instagram' | 'messenger' | 'web_chat' | 'sms' | 'all';
  kind: 'marketing' | 'privacy';
  state: 'opted_in' | 'opted_out' | 'unknown';
  source: ConsentSource;
  policy_version: string | null;
  created_at: string;
}

/** The contact's consent history, newest first (Messenger's part, which a STOP on every channel writes, only while Messenger is switched on), read as the member; null when the contact is not in this workspace. */
export function listContactConsentEvents(tenant: TenantContext, contactId: string, limit = 50): Promise<ConsentEvent[] | null> {
  return withTenant(tenant, async (tx) => {
    const contact = await tx.$queryRaw<unknown[]>`SELECT 1 FROM contacts WHERE account_id=${tenant.accountId}::uuid AND id=${contactId}::uuid`;
    if (!contact.length) return null;
    const rows = await tx.$queryRaw<(Omit<ConsentEvent, 'created_at'> & { created_at: Date })[]>`
      SELECT id::text AS id, channel, kind, state, source, policy_version, created_at FROM contact_consent_events
      WHERE account_id=${tenant.accountId}::uuid AND contact_id=${contactId}::uuid
        AND (channel<>'messenger' OR ${messengerEnabled()}::boolean)
      ORDER BY created_at DESC, id DESC LIMIT ${limit}`;
    return rows.map((row) => ({ ...row, created_at: row.created_at.toISOString() }));
  });
}

export interface ConsentPolicy {
  opt_out_blocks: OptOutBlocks;
  policy_version: string | null;
}

export const POLICY_VERSION_CHARS = 40;

export class ConsentPolicyError extends Error {
  readonly code = 'invalid_policy';
  constructor() {
    super('invalid_policy');
    this.name = 'ConsentPolicyError';
  }
}

/** Validates a PUT /api/account/consent-policy body. Pure. */
export function parseConsentPolicyInput(body: unknown): ConsentPolicy {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ConsentPolicyError();
  const { opt_out_blocks: blocks, policy_version: version } = body as Record<string, unknown>;
  if (!(OPT_OUT_BLOCKS as readonly unknown[]).includes(blocks)) throw new ConsentPolicyError();
  if (version !== undefined && version !== null && typeof version !== 'string') throw new ConsentPolicyError();
  const label = version?.trim() || null;
  // PostgreSQL text cannot hold NUL.
  if (label && (label.length > POLICY_VERSION_CHARS || label.includes('\u0000'))) throw new ConsentPolicyError();
  return { opt_out_blocks: blocks as OptOutBlocks, policy_version: label };
}

/** The defaults when never saved. */
export async function consentPolicyTx(tx: TenantTransaction, accountId: string): Promise<ConsentPolicy> {
  const rows = await tx.$queryRaw<ConsentPolicy[]>`SELECT opt_out_blocks, policy_version FROM consent_settings WHERE account_id=${accountId}::uuid`;
  return rows[0] ?? { opt_out_blocks: 'marketing', policy_version: null };
}

/** Members read it as themselves; the defaults when never saved. */
export function readConsentPolicy(tenant: TenantContext): Promise<ConsentPolicy> {
  return withTenant(tenant, (tx) => consentPolicyTx(tx, tenant.accountId));
}

/** Saves the two fields as the admin (RLS admin write) with one audit row; the keywords and replies stay as saved. */
export function saveConsentPolicy(tenant: TenantContext, policy: ConsentPolicy): Promise<ConsentPolicy> {
  return withTenant(tenant, async (tx) => {
    await tx.$executeRaw`INSERT INTO consent_settings(account_id, opt_out_blocks, policy_version, updated_by)
      VALUES(${tenant.accountId}::uuid, ${policy.opt_out_blocks}, ${policy.policy_version}, ${tenant.userId ?? null}::uuid)
      ON CONFLICT(account_id) DO UPDATE SET opt_out_blocks=EXCLUDED.opt_out_blocks, policy_version=EXCLUDED.policy_version,
        updated_by=EXCLUDED.updated_by`;
    await tx.$executeRaw`INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
      VALUES(${tenant.accountId}::uuid, ${tenant.userId ?? null}::uuid, 'consent_policy.updated', ${tenant.accountId}, ${JSON.stringify(policy)}::jsonb)`;
    return consentPolicyTx(tx, tenant.accountId);
  });
}
