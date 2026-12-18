import { requireIntegrationRoom } from '@/lib/billing/limits';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { decrypt, encrypt } from '@/lib/whatsapp/encryption';
import { keyMode } from './razorpay';
import { enabledLinkProviderNames, payuEnabled } from './payu-enabled';
import type { PayuSecrets } from './payu';
import type { LinkProviderName, LinkSecrets } from './link-provider';

/**
 * Payment provider credentials. Secrets are encrypted at rest and the app role
 * cannot even SELECT the secret columns (column grants), so anything the app
 * client reads is safe to return to the browser. Secrets are read only here,
 * through the worker role, for a server-side provider call.
 */

/** What a member may see about a connected provider. Never contains secrets. */
export interface PaymentProviderPublic {
  id: string;
  provider: LinkProviderName;
  mode: 'test' | 'live';
  /** Razorpay key id, or the PayU merchant key (both public). */
  key_id: string;
  connected_at: Date;
  /** PayU's MID (null for Razorpay). */
  merchant_id: string | null;
  /** The workspace's default payment-link provider (v1.5-h). */
  is_default: boolean;
}

export class PaymentProviderError extends Error {
  constructor(public readonly reason: 'invalid_key' | 'not_connected') {
    super(reason === 'invalid_key' ? 'Invalid payment provider key' : 'Payment provider is not connected');
    this.name = 'PaymentProviderError';
  }
}

const publicSelect = { id: true, provider: true, mode: true, key_id: true, connected_at: true, merchant_id: true, is_default: true } as const;

/** The connected provider for members (any role), or null. `tx` is an app-role tenant transaction. */
export async function getPaymentProvider(tx: TenantTransaction, accountId: string, provider: LinkProviderName = 'razorpay'): Promise<PaymentProviderPublic | null> {
  const row = await tx.payment_providers.findFirst({ where: { account_id: accountId, provider }, select: publicSelect });
  return (row as PaymentProviderPublic | null) ?? null;
}

/**
 * Connects or replaces Razorpay credentials. Admin only (RLS refuses others).
 * The mode follows the key id prefix. A missing `webhookSecret` keeps the
 * stored one. Test the credentials (razorpay.testCredentials) before calling.
 */
export async function savePaymentProvider(
  tx: TenantTransaction,
  accountId: string,
  input: { keyId: string; keySecret: string; webhookSecret?: string | null },
): Promise<PaymentProviderPublic> {
  const keyId = input.keyId.trim();
  const mode = keyMode(keyId);
  if (!mode || !input.keySecret) throw new PaymentProviderError('invalid_key');
  const keySecretEnc = encrypt(input.keySecret);
  const webhookSecretEnc = input.webhookSecret ? encrypt(input.webhookSecret) : null;
  const where = { account_id: accountId, provider: 'razorpay' };
  const data = {
    mode, key_id: keyId, key_secret_enc: keySecretEnc, connected_at: new Date(),
    ...(webhookSecretEnc ? { webhook_secret_enc: webhookSecretEnc } : {}),
  };
  const updated = await tx.payment_providers.updateMany({ where, data });
  if (updated.count === 0) {
    // A new connection takes a slot of the plan's integrations (replacing keys never checks).
    await requireIntegrationRoom(tx, accountId);
    await tx.payment_providers.createMany({ data: [{ ...where, ...data }] });
  }
  const row = await getPaymentProvider(tx, accountId);
  if (!row) throw new PaymentProviderError('not_connected');
  return row;
}

/** Disconnects a provider (Razorpay unless named). Admin only. */
export async function deletePaymentProvider(tx: TenantTransaction, accountId: string, provider: LinkProviderName = 'razorpay'): Promise<boolean> {
  const { count } = await tx.payment_providers.deleteMany({ where: { account_id: accountId, provider } });
  return count > 0;
}

export interface RazorpaySecrets {
  keyId: string;
  keySecret: string;
  webhookSecret: string | null;
  mode: 'test' | 'live';
}

/** Decrypted Razorpay credentials for a server-side call. Never return or log the result. */
export async function loadRazorpaySecrets(accountId: string): Promise<RazorpaySecrets> {
  const row = await withTenant({ accountId, role: 'owner' }, (tx) => tx.payment_providers.findFirst({
    where: { account_id: accountId, provider: 'razorpay' },
    select: { key_id: true, key_secret_enc: true, webhook_secret_enc: true, mode: true },
  }), getWorkerPrisma());
  if (!row) throw new PaymentProviderError('not_connected');
  return {
    keyId: row.key_id,
    keySecret: decrypt(row.key_secret_enc),
    webhookSecret: row.webhook_secret_enc ? decrypt(row.webhook_secret_enc) : null,
    mode: row.mode as 'test' | 'live',
  };
}

// ---------------------------------------------------------------------------
// PayU and the provider choice (v1.5-h, behind PAYU_ENABLED)

export interface PayuProviderInput {
  merchantKey: string;
  salt: string;
  clientId: string;
  clientSecret: string;
  merchantId: string;
  mode: 'test' | 'live';
}

/**
 * Connects or replaces PayU credentials. Admin only (RLS refuses others). The salt is encrypted into
 * key_secret_enc and the OAuth client secret into client_secret_enc; webhook_secret_enc stays NULL (the
 * webhook hash uses the salt). Test the OAuth client (payu.testCredentials) before calling.
 */
export async function savePayuProvider(tx: TenantTransaction, accountId: string, input: PayuProviderInput): Promise<PaymentProviderPublic> {
  const merchantKey = input.merchantKey.trim();
  if (!/^[A-Za-z0-9]{1,50}$/.test(merchantKey) || !/^\d{1,20}$/.test(input.merchantId) || !input.salt || !input.clientId || !input.clientSecret
    || (input.mode !== 'test' && input.mode !== 'live')) throw new PaymentProviderError('invalid_key');
  const where = { account_id: accountId, provider: 'payu' };
  const data = {
    mode: input.mode, key_id: merchantKey, key_secret_enc: encrypt(input.salt), merchant_id: input.merchantId,
    client_id: input.clientId, client_secret_enc: encrypt(input.clientSecret), connected_at: new Date(),
  };
  const updated = await tx.payment_providers.updateMany({ where, data });
  if (updated.count === 0) {
    await requireIntegrationRoom(tx, accountId);
    await tx.payment_providers.createMany({ data: [{ ...where, ...data }] });
  }
  const row = await getPaymentProvider(tx, accountId, 'payu');
  if (!row) throw new PaymentProviderError('not_connected');
  return row;
}

/** Decrypted PayU credentials for a server-side call (worker role). Throws not_connected while PAYU_ENABLED is off. Never return or log the result. */
export async function loadPayuSecrets(accountId: string): Promise<PayuSecrets> {
  if (!payuEnabled()) throw new PaymentProviderError('not_connected');
  const row = await withTenant({ accountId, role: 'owner' }, (tx) => tx.payment_providers.findFirst({
    where: { account_id: accountId, provider: 'payu' },
    select: { key_id: true, key_secret_enc: true, merchant_id: true, client_id: true, client_secret_enc: true, mode: true },
  }), getWorkerPrisma());
  if (!row || !row.merchant_id || !row.client_id || !row.client_secret_enc) throw new PaymentProviderError('not_connected');
  return {
    merchantKey: row.key_id,
    salt: decrypt(row.key_secret_enc),
    merchantId: row.merchant_id,
    clientId: row.client_id,
    clientSecret: decrypt(row.client_secret_enc),
    mode: row.mode as 'test' | 'live',
  };
}

/** The credentials of one provider, tagged with its name. Throws PaymentProviderError('not_connected'). */
export async function loadLinkSecrets(accountId: string, provider: LinkProviderName): Promise<LinkSecrets> {
  if (provider === 'payu') return { provider: 'payu', ...(await loadPayuSecrets(accountId)) };
  return { provider: 'razorpay', ...(await loadRazorpaySecrets(accountId)) };
}

export { enabledLinkProviderNames };

/** The connected providers the switch allows, the default first, then Razorpay, then PayU (worker read). */
export async function connectedLinkProviders(accountId: string): Promise<LinkProviderName[]> {
  const enabled = enabledLinkProviderNames();
  const rows = await withTenant({ accountId, role: 'owner' }, (tx) => tx.payment_providers.findMany({
    where: { account_id: accountId, provider: { in: enabled } }, select: { provider: true, is_default: true },
  }), getWorkerPrisma());
  const rank = (r: { provider: string; is_default: boolean }) => (r.is_default ? 0 : 1) * 10 + (r.provider === 'razorpay' ? 0 : 1);
  return rows.sort((a, b) => rank(a) - rank(b)).map((r) => r.provider as LinkProviderName);
}

/**
 * The provider a new link in `currency` goes to. PayU takes INR only, so a link in another currency skips it
 * (Razorpay when connected); null when PayU is the only one connected. Throws PaymentProviderError('not_connected')
 * when none is connected.
 */
export async function resolveLinkProvider(accountId: string, currency = 'INR'): Promise<LinkProviderName | null> {
  const connected = await connectedLinkProviders(accountId);
  if (!connected.length) throw new PaymentProviderError('not_connected');
  return connected.find((p) => currency === 'INR' || p !== 'payu') ?? null;
}

/**
 * Makes `provider` the workspace's default for new links. Admin only (RLS). Two updates, because a single
 * flip can hit the one-default-per-workspace index; throws not_connected (rolling both back) when the
 * provider has no row.
 */
export async function setDefaultLinkProvider(tx: TenantTransaction, accountId: string, provider: LinkProviderName): Promise<void> {
  await tx.payment_providers.updateMany({ where: { account_id: accountId, is_default: true }, data: { is_default: false } });
  const { count } = await tx.payment_providers.updateMany({ where: { account_id: accountId, provider }, data: { is_default: true } });
  if (count === 0) throw new PaymentProviderError('not_connected');
}
