/**
 * A shop's own web address (v1.4-f), and since backlog 87 the one of a workspace's tracked links (`purpose`): claim, proof and removal. Browser routes call these with the caller's live session (withTenant,
 * app role): agents read, admins write, and the row policies enforce the same rule.
 *
 * pending -> verified: only the worker, after it found our TXT record (DNS only, the seller's site is never fetched).
 * verified -> active: only Bodhinox staff, in the platform console, once the address is connected at the hosting side.
 * verified or active -> stopped: the worker asks for the record of every proven address once a day; two definite misses some hours
 * apart stop it (a DNS error never does). stopped -> verified: "Check now" once the record is back. Both through shop_domain_recheck.
 * A links' address that was active goes back to active by itself: it is checked every day while it is stopped, too.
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
import { seeLinkAddresses } from './link-domain';
import { anyCustomDomainEnabled, domainPurposeEnabled, LINK_UNCHECKED_DAYS, parseShopHostname, shopDomainOrigin, type DomainPurpose } from './shop-domain-config';
import { forgetShopDomain } from './shop-domain-lookup';
import { ownershipRecordName, ownershipRecordValue, shopDomainProvider, type DnsRecord } from './shop-domain-provider';
import { auditStoreChange, StoreError } from './store-settings';

export type ShopDomainStatus = 'pending' | 'verified' | 'active' | 'stopped';
export type ShopDomainCheckError = 'not_found' | 'mismatch' | 'dns_error' | 'taken';

export interface ShopDomainView {
  id: string;
  hostname: string;
  status: ShopDomainStatus;
  checkError: ShopDomainCheckError | null;
  lastCheckedAt: string | null;
  records: DnsRecord[];
  /** The address to open once it is active. Null for a links' address: it has no page of its own. */
  url: string | null;
}
/** shopSaved: whether an address can be claimed yet; a links' address needs no shop. */
export interface ShopDomainReply { domain: ShopDomainView | null; shopSaved: boolean }

/** The plan feature each kind of address needs. */
const FEATURE = { shop: 'storefront', links: 'click_tracking' } as const;

interface Row {
  id: string; purpose: DomainPurpose; hostname: string; token: string; status: ShopDomainStatus; check_error: ShopDomainCheckError | null; last_checked_at: Date | null;
  cname_target: string | null; provider_txt_name: string | null; provider_txt_value: string | null;
  /** New links do not use it: no check got an answer for LINK_UNCHECKED_DAYS. */
  unchecked: boolean;
}

async function loadLive(tx: TenantTransaction, accountId: string, purpose: DomainPurpose): Promise<Row | null> {
  if (purpose === 'links') await seeLinkAddresses(tx);
  const [row] = await tx.$queryRaw<Row[]>`SELECT id::text AS id, purpose, hostname, token, status, check_error, last_checked_at, cname_target,
      provider_txt_name, provider_txt_value,
      purpose='links' AND status='active' AND last_checked_at <= now() - make_interval(days => ${LINK_UNCHECKED_DAYS}::int) AS unchecked
    FROM shop_domains WHERE account_id=${accountId}::uuid AND purpose=${purpose} AND status<>'removing'`;
  return row ?? null;
}

async function shopHandle(tx: TenantTransaction, accountId: string): Promise<string | null> {
  const [row] = await tx.$queryRaw<{ handle: string }[]>`SELECT handle FROM shop_storefronts WHERE account_id=${accountId}::uuid`;
  return row?.handle ?? null;
}

const view = (row: Row): ShopDomainView => ({
  id: row.id, hostname: row.hostname, status: row.status, checkError: row.check_error ?? (row.unchecked ? 'dns_error' : null), lastCheckedAt: row.last_checked_at?.toISOString() ?? null,
  records: shopDomainProvider.records(row), url: row.status === 'active' && row.purpose === 'shop' ? shopDomainOrigin(row.hostname) : null,
});

async function replyTx(tx: TenantTransaction, accountId: string, purpose: DomainPurpose): Promise<ShopDomainReply> {
  const row = await loadLive(tx, accountId, purpose);
  return { domain: row && view(row), shopSaved: purpose === 'links' || (await shopHandle(tx, accountId)) !== null };
}

/** Without the plan feature only a workspace that still has an address gets an answer, so that it can take it off. */
export function getShopDomain(ctx: TenantContext, purpose: DomainPurpose = 'shop'): Promise<ShopDomainReply> {
  return withTenant(ctx, async (tx) => {
    const reply = await replyTx(tx, ctx.accountId, purpose);
    if (!reply.domain) await requireFeature(tx, ctx.accountId, FEATURE[purpose]);
    return reply;
  });
}

const VERIFY_JOB = 'shop.domain_verify';

/** Claim an address (admins). The row is committed first; if its check cannot be queued the caller sees an error and "Check now" recovers it. */
export async function claimShopDomain(ctx: TenantContext & { userId: string }, raw: unknown, purpose: DomainPurpose = 'shop'): Promise<ShopDomainReply> {
  const parsed = parseShopHostname(raw);
  if (parsed.error) throw new StoreError(parsed.error === 'needs_subdomain' ? 'domain_needs_subdomain' : 'invalid_domain', { field: 'hostname' });
  const { hostname } = parsed;
  let reply: ShopDomainReply;
  try {
    reply = await withTenant(ctx, async (tx) => {
      await requireFeature(tx, ctx.accountId, FEATURE[purpose]);
      if (purpose === 'shop' && !(await shopHandle(tx, ctx.accountId))) throw new StoreError('shop_not_set_up');
      if (await loadLive(tx, ctx.accountId, purpose)) throw new StoreError('domain_exists');
      const [{ taken }] = await tx.$queryRaw<{ taken: boolean }[]>`SELECT shop_domain_taken(${hostname}) AS taken`;
      // One address opens one thing: not the shop and the links of the same workspace either.
      const other = await loadLive(tx, ctx.accountId, purpose === 'shop' ? 'links' : 'shop');
      if (taken || other?.hostname === hostname) throw new StoreError('domain_taken');
      const [row] = await tx.$queryRaw<{ id: string }[]>`INSERT INTO shop_domains(account_id,hostname,created_by,purpose)
        VALUES(${ctx.accountId}::uuid,${hostname},${ctx.userId}::uuid,${purpose}) RETURNING id::text AS id`;
      await auditStoreChange(tx, ctx, 'commerce.shop_domain_claimed', row.id, { hostname, purpose });
      return replyTx(tx, ctx.accountId, purpose);
    });
  } catch (error) {
    // Two claims at once: one live address per workspace and kind.
    if (isUniqueViolation(error)) throw new StoreError('domain_exists');
    throw error;
  }
  const id = reply.domain!.id;
  await enqueueJob(VERIFY_JOB, { domainId: id, attempt: 0, manual: false }, { tenantId: ctx.accountId, dedupeKey: `${VERIFY_JOB}:${id}:0` });
  return reply;
}

/** "Check now" (admins): one extra check, at most one a minute, of an address that waits for its record (new, or stopped). */
export async function checkShopDomain(ctx: TenantContext, purpose: DomainPurpose = 'shop', now = new Date()): Promise<void> {
  const row = await withTenant(ctx, async (tx) => {
    await requireFeature(tx, ctx.accountId, FEATURE[purpose]);
    return loadLive(tx, ctx.accountId, purpose);
  });
  if (!row) throw new StoreError('not_found');
  if (row.status !== 'pending' && row.status !== 'stopped') throw new StoreError('conflict');
  await enqueueJob(VERIFY_JOB, { domainId: row.id, attempt: 0, manual: true },
    { tenantId: ctx.accountId, dedupeKey: `${VERIFY_JOB}:${row.id}:manual:${Math.floor(now.getTime() / 60_000)}` });
}

/** Take the address off (admins). It needs no plan feature: a workspace that lost the shop can still let go of its address. */
export async function removeShopDomain(ctx: TenantContext & { userId: string }, purpose: DomainPurpose = 'shop'): Promise<void> {
  const gone = await withTenant(ctx, async (tx) => {
    if (purpose === 'links') await seeLinkAddresses(tx);
    const handle = await shopHandle(tx, ctx.accountId);
    // An unproven claim leaves nothing behind; a proven one waits for staff to delete it at the hosting side.
    let [row] = await tx.$queryRaw<{ id: string; hostname: string }[]>`DELETE FROM shop_domains
      WHERE account_id=${ctx.accountId}::uuid AND purpose=${purpose} AND status='pending' RETURNING id::text AS id, hostname`;
    if (!row) [row] = await tx.$queryRaw<{ id: string; hostname: string }[]>`UPDATE shop_domains SET status='removing'
      WHERE account_id=${ctx.accountId}::uuid AND purpose=${purpose} AND status IN ('verified','active','stopped') RETURNING id::text AS id, hostname`;
    if (!row) throw new StoreError('not_found');
    await auditStoreChange(tx, ctx, 'commerce.shop_domain_removed', row.id, { hostname: row.hostname, purpose });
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

export type ResolveHost = (name: string) => Promise<string[]>;
/** The DNS said for certain that there is no such record. */
const noRecord = (error: unknown): boolean => ['ENOTFOUND', 'ENODATA'].includes((error as { code?: string } | null)?.code ?? '');
const resolveHost: ResolveHost = async (name) => {
  const resolver = new Resolver({ timeout: 5_000, tries: 2 });
  return resolver.resolve4(name).catch((error) => { if (noRecord(error)) return resolver.resolve6(name); throw error; });
};

/** Where the address itself leads (backlog 87): null = somewhere. No answer proves nothing, as in lookFor. */
async function lookForAddress(hostname: string, resolve: ResolveHost): Promise<'not_found' | 'dns_error' | null> {
  try {
    return (await resolve(hostname)).length ? null : 'not_found';
  } catch (error) {
    return noRecord(error) ? 'not_found' : 'dns_error';
  }
}

type RecheckOutcome = 'kept' | 'missed' | 'stopped' | 'verified' | 'active' | 'taken' | 'gone';
export type ShopDomainCheckOutcome = 'off' | RecheckOutcome | ShopDomainCheckError;
export interface ShopDomainVerifyPayload { domainId: string; attempt: number; manual: boolean }

/** A definite miss on a proven address is checked again this much later (shop_domain_recheck wants at least five hours in between). */
const CONFIRM_MS = 6 * 3_600_000;
const DAY_MS = 24 * 3_600_000;

type Tenant = <T>(work: (tx: TenantTransaction) => Promise<T>) => Promise<T>;

/** One check of a proven or stopped address: the database decides under the row lock what the answer means. */
async function recheck(tenant: Tenant, accountId: string, id: string, row: { hostname: string; token: string },
  problem: Awaited<ReturnType<typeof lookFor>>, now: Date): Promise<ShopDomainCheckOutcome> {
  // The DNS did not answer: that proves nothing, so nothing changes. Tomorrow's check asks again. Without an answer for
  // LINK_UNCHECKED_DAYS new links use the standard address (linkOriginTx).
  if (problem === 'dns_error') return problem;
  const { outcome, handle } = await tenant(async (tx) => {
    const [done] = await tx.$queryRaw<{ outcome: RecheckOutcome }[]>`SELECT shop_domain_recheck(${id}::uuid, ${row.token}, ${problem ?? 'found'}) AS outcome`;
    return { outcome: done.outcome, handle: done.outcome === 'stopped' ? await shopHandle(tx, accountId) : null };
  });
  if (outcome === 'stopped' || outcome === 'active') forgetShopDomain(row.hostname, handle);
  // If this cannot be queued, the job is tried again, and tomorrow's check confirms as well.
  if (outcome === 'missed') await enqueueJob(VERIFY_JOB, { domainId: id, attempt: 0, manual: true },
    { tenantId: accountId, dedupeKey: `${VERIFY_JOB}:${id}:confirm:${Math.floor(now.getTime() / DAY_MS)}`, runAt: new Date(now.getTime() + CONFIRM_MS) });
  return outcome;
}

let lastSchedule = Number.NEGATIVE_INFINITY;

/** Queues one check per proven address (and stopped one of tracked links) and UTC day; looks at most once an hour per process. 0 without a query while the switch is off. */
export async function scheduleShopDomainChecks(now: number = Date.now(), force = false): Promise<number> {
  if (!anyCustomDomainEnabled() || (!force && now - lastSchedule < 3_600_000)) return 0;
  const rows = await getWorkerPrisma().$queryRaw<{ account_id: string; id: string }[]>`
    SELECT account_id::text AS account_id, id::text AS id FROM crm_shop_domains_to_recheck()`;
  for (const { account_id, id } of rows)
    await enqueueJob(VERIFY_JOB, { domainId: id, attempt: 0, manual: true }, { tenantId: account_id, dedupeKey: `${VERIFY_JOB}:${id}:day:${Math.floor(now / DAY_MS)}` });
  lastSchedule = now;
  return rows.length;
}

/**
 * One check of an address. Safe to repeat: it reads public DNS and only moves the same row. A pending one is verified on our record;
 * an automatic check that did not succeed queues the next one before it finishes (1, 2, 4 ... 60 minutes apart). A proven or
 * stopped one goes through recheck.
 */
export async function handleShopDomainVerifyJob(accountId: string, { domainId, attempt, manual }: ShopDomainVerifyPayload,
  resolve: ResolveTxt = resolveTxt, now = () => new Date(), resolveAddress: ResolveHost = resolveHost): Promise<ShopDomainCheckOutcome> {
  if (!anyCustomDomainEnabled()) return 'off';
  const tenant: Tenant = (work) => withTenant({ accountId, role: 'owner' }, async (tx) => { await seeLinkAddresses(tx); return work(tx); }, getWorkerPrisma());
  const [row] = await tenant((tx) => tx.$queryRaw<{ purpose: DomainPurpose; hostname: string; token: string; created_at: Date; status: ShopDomainStatus; activated_at: Date | null }[]>`
    SELECT purpose, hostname, token, created_at, status, activated_at FROM shop_domains WHERE account_id=${accountId}::uuid AND id=${domainId}::uuid AND status<>'removing'`);
  if (!row) return 'gone';
  if (!domainPurposeEnabled(row.purpose)) return 'off';

  const save = (error: ShopDomainCheckError) => tenant((tx) => tx.$executeRaw`UPDATE shop_domains SET check_error=${error}, last_checked_at=now()
    WHERE account_id=${accountId}::uuid AND id=${domainId}::uuid AND token=${row.token} AND status='pending'`);

  let problem = await lookFor(row.hostname, row.token, resolve);
  // New links must not start with an address that no longer leads here, so a connected links' address needs its routing record too,
  // also to come back after a stop.
  if (!problem && row.purpose === 'links' && row.activated_at) problem = await lookForAddress(row.hostname, resolveAddress);
  if (row.status !== 'pending') return recheck(tenant, accountId, domainId, row, problem, now());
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
