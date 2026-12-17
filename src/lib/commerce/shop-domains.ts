/**
 * A shop's own web address (v1.4-f): claim, proof and removal. Browser routes call these with the caller's live session (withTenant,
 * app role): agents read, admins write, and the row policies enforce the same rule.
 *
 * pending -> verified: only the worker, after it found our TXT record (DNS only, the seller's site is never fetched).
 * verified -> active: only Bodhinox staff, in the platform console, once the address is connected at the hosting side.
 * Removing an active address stops it at once; the row waits as 'removing' until staff deleted it at the hosting side. Staff can
 * release a proven address too (its owner changed, the workspace was abandoned).
 * The token is a public DNS value but is never logged.
 */
import { Resolver } from 'node:dns/promises';
import { requireFeature } from '@/lib/billing/entitlements';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { enqueueJob } from '@/lib/jobs/queue';
import { isUniqueViolation } from './returns';
import { parseShopHostname, shopCustomDomainEnabled, shopDomainOrigin } from './shop-domain-config';
import { forgetShopDomain } from './shop-domain-lookup';
import { ownershipRecordName, ownershipRecordValue, shopDomainProvider, type DnsRecord } from './shop-domain-provider';
import { auditStoreChange, StoreError } from './store-settings';

export type ShopDomainStatus = 'pending' | 'verified' | 'active';
export type ShopDomainCheckError = 'not_found' | 'mismatch' | 'dns_error' | 'taken';

export interface ShopDomainView {
  id: string;
  hostname: string;
  status: ShopDomainStatus;
  checkError: ShopDomainCheckError | null;
  lastCheckedAt: string | null;
  records: DnsRecord[];
  /** The address to open once it is active. */
  url: string | null;
}
export interface ShopDomainReply { domain: ShopDomainView | null; shopSaved: boolean }

interface Row {
  id: string; hostname: string; token: string; status: ShopDomainStatus; check_error: ShopDomainCheckError | null; last_checked_at: Date | null;
  cname_target: string | null; provider_txt_name: string | null; provider_txt_value: string | null;
}

async function loadLive(tx: TenantTransaction, accountId: string): Promise<Row | null> {
  const [row] = await tx.$queryRaw<Row[]>`SELECT id::text AS id, hostname, token, status, check_error, last_checked_at, cname_target,
      provider_txt_name, provider_txt_value
    FROM shop_domains WHERE account_id=${accountId}::uuid AND status<>'removing'`;
  return row ?? null;
}

async function shopHandle(tx: TenantTransaction, accountId: string): Promise<string | null> {
  const [row] = await tx.$queryRaw<{ handle: string }[]>`SELECT handle FROM shop_storefronts WHERE account_id=${accountId}::uuid`;
  return row?.handle ?? null;
}

const view = (row: Row): ShopDomainView => ({
  id: row.id, hostname: row.hostname, status: row.status, checkError: row.check_error, lastCheckedAt: row.last_checked_at?.toISOString() ?? null,
  records: shopDomainProvider.records(row), url: row.status === 'active' ? shopDomainOrigin(row.hostname) : null,
});

async function replyTx(tx: TenantTransaction, accountId: string): Promise<ShopDomainReply> {
  const row = await loadLive(tx, accountId);
  return { domain: row && view(row), shopSaved: (await shopHandle(tx, accountId)) !== null };
}

/** Without the plan feature only a workspace that still has an address gets an answer, so that it can take it off. */
export function getShopDomain(ctx: TenantContext): Promise<ShopDomainReply> {
  return withTenant(ctx, async (tx) => {
    const reply = await replyTx(tx, ctx.accountId);
    if (!reply.domain) await requireFeature(tx, ctx.accountId, 'storefront');
    return reply;
  });
}

const VERIFY_JOB = 'shop.domain_verify';

/** Claim an address (admins). The row is committed first; if its check cannot be queued the caller sees an error and "Check now" recovers it. */
export async function claimShopDomain(ctx: TenantContext & { userId: string }, raw: unknown): Promise<ShopDomainReply> {
  const parsed = parseShopHostname(raw);
  if (parsed.error) throw new StoreError(parsed.error === 'needs_subdomain' ? 'domain_needs_subdomain' : 'invalid_domain', { field: 'hostname' });
  const { hostname } = parsed;
  let reply: ShopDomainReply;
  try {
    reply = await withTenant(ctx, async (tx) => {
      await requireFeature(tx, ctx.accountId, 'storefront');
      if (!(await shopHandle(tx, ctx.accountId))) throw new StoreError('shop_not_set_up');
      if (await loadLive(tx, ctx.accountId)) throw new StoreError('domain_exists');
      const [{ taken }] = await tx.$queryRaw<{ taken: boolean }[]>`SELECT shop_domain_taken(${hostname}) AS taken`;
      if (taken) throw new StoreError('domain_taken');
      const [row] = await tx.$queryRaw<{ id: string }[]>`INSERT INTO shop_domains(account_id,hostname,created_by)
        VALUES(${ctx.accountId}::uuid,${hostname},${ctx.userId}::uuid) RETURNING id::text AS id`;
      await auditStoreChange(tx, ctx, 'commerce.shop_domain_claimed', row.id, { hostname });
      return replyTx(tx, ctx.accountId);
    });
  } catch (error) {
    // Two claims at once: one live address per workspace.
    if (isUniqueViolation(error)) throw new StoreError('domain_exists');
    throw error;
  }
  const id = reply.domain!.id;
  await enqueueJob(VERIFY_JOB, { domainId: id, attempt: 0, manual: false }, { tenantId: ctx.accountId, dedupeKey: `${VERIFY_JOB}:${id}:0` });
  return reply;
}

/** "Check now" (admins): one extra check, at most one a minute. Only a pending address has anything to check. */
export async function checkShopDomain(ctx: TenantContext, now = new Date()): Promise<void> {
  const row = await withTenant(ctx, async (tx) => {
    await requireFeature(tx, ctx.accountId, 'storefront');
    return loadLive(tx, ctx.accountId);
  });
  if (!row) throw new StoreError('not_found');
  if (row.status !== 'pending') throw new StoreError('conflict');
  await enqueueJob(VERIFY_JOB, { domainId: row.id, attempt: 0, manual: true },
    { tenantId: ctx.accountId, dedupeKey: `${VERIFY_JOB}:${row.id}:manual:${Math.floor(now.getTime() / 60_000)}` });
}

/** Take the address off (admins). It needs no plan feature: a workspace that lost the shop can still let go of its address. */
export async function removeShopDomain(ctx: TenantContext & { userId: string }): Promise<void> {
  const gone = await withTenant(ctx, async (tx) => {
    const handle = await shopHandle(tx, ctx.accountId);
    // An unproven claim leaves nothing behind; a proven one waits for staff to delete it at the hosting side.
    let [row] = await tx.$queryRaw<{ id: string; hostname: string }[]>`DELETE FROM shop_domains
      WHERE account_id=${ctx.accountId}::uuid AND status='pending' RETURNING id::text AS id, hostname`;
    if (!row) [row] = await tx.$queryRaw<{ id: string; hostname: string }[]>`UPDATE shop_domains SET status='removing'
      WHERE account_id=${ctx.accountId}::uuid AND status IN ('verified','active') RETURNING id::text AS id, hostname`;
    if (!row) throw new StoreError('not_found');
    await auditStoreChange(tx, ctx, 'commerce.shop_domain_removed', row.id, { hostname: row.hostname });
    return { hostname: row.hostname, handle };
  });
  forgetShopDomain(gone.hostname, gone.handle);
}

// ---------------------------------------------------------------------------
// Worker: look for the TXT record

/** Automatic checks stop this long after the claim; "Check now" still works. */
export const VERIFY_WINDOW_MS = 72 * 3_600_000;
export const verifyDelayMs = (attempt: number): number => Math.min(2 ** Math.min(attempt, 6), 60) * 60_000;

export type ResolveTxt = (name: string) => Promise<string[][]>;
const resolveTxt: ResolveTxt = (name) => new Resolver({ timeout: 5_000, tries: 2 }).resolveTxt(name);

/** null = our record is there. Only an exact value counts; a long record arrives in chunks. */
async function lookFor(hostname: string, token: string, resolve: ResolveTxt): Promise<Exclude<ShopDomainCheckError, 'taken'> | null> {
  try {
    const found = (await resolve(ownershipRecordName(hostname))).map((chunks) => chunks.join(''));
    if (found.includes(ownershipRecordValue(token))) return null;
    return found.length ? 'mismatch' : 'not_found';
  } catch (error) {
    const code = (error as { code?: string } | null)?.code;
    return code === 'ENOTFOUND' || code === 'ENODATA' ? 'not_found' : 'dns_error';
  }
}

export interface ShopDomainVerifyPayload { domainId: string; attempt: number; manual: boolean }

/**
 * One check of a pending address. Safe to repeat: it reads public DNS and only moves the same pending row. An automatic check that
 * did not succeed queues the next one before it finishes (1, 2, 4 ... 60 minutes apart).
 */
export async function handleShopDomainVerifyJob(accountId: string, { domainId, attempt, manual }: ShopDomainVerifyPayload,
  resolve: ResolveTxt = resolveTxt, now = () => new Date()): Promise<'off' | 'gone' | 'verified' | ShopDomainCheckError> {
  if (!shopCustomDomainEnabled()) return 'off';
  const tenant = <T>(work: (tx: TenantTransaction) => Promise<T>) => withTenant({ accountId, role: 'owner' }, work, getWorkerPrisma());
  const [row] = await tenant((tx) => tx.$queryRaw<{ hostname: string; token: string; created_at: Date }[]>`
    SELECT hostname, token, created_at FROM shop_domains WHERE account_id=${accountId}::uuid AND id=${domainId}::uuid AND status='pending'`);
  if (!row) return 'gone';

  const save = (error: ShopDomainCheckError) => tenant((tx) => tx.$executeRaw`UPDATE shop_domains SET check_error=${error}, last_checked_at=now()
    WHERE account_id=${accountId}::uuid AND id=${domainId}::uuid AND token=${row.token} AND status='pending'`);

  const problem = await lookFor(row.hostname, row.token, resolve);
  if (problem === null) {
    try {
      const changed = await tenant((tx) => tx.$executeRaw`UPDATE shop_domains SET status='verified', verified_at=now(), last_checked_at=now(), check_error=NULL
        WHERE account_id=${accountId}::uuid AND id=${domainId}::uuid AND token=${row.token} AND status='pending'`);
      return changed === 1 ? 'verified' : 'gone';
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      // Another workspace proved the same address first.
      await save('taken');
      return 'taken';
    }
  }
  if ((await save(problem)) !== 1) return 'gone';
  if (!manual && now().getTime() - row.created_at.getTime() < VERIFY_WINDOW_MS)
    await enqueueJob(VERIFY_JOB, { domainId, attempt: attempt + 1, manual: false }, {
      tenantId: accountId, dedupeKey: `${VERIFY_JOB}:${domainId}:${attempt + 1}`, runAt: new Date(now().getTime() + verifyDelayMs(attempt)),
    });
  return problem;
}
