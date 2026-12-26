// ============================================================
// A picture or file per person (v3.1-a). A CSV column gives each
// recipient their own public https link for the template header. The
// address is checked without the network when the campaign is created; the
// worker opens every link (type, size, public address) before the first
// message of a pass goes out. A link that cannot be used skips that person
// with a reason: nobody is sent the template's sample or someone else's file.
// Server only. Links are customer content: never logged.
// ============================================================

import { isIP } from 'node:net';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { safeFetch } from '@/lib/webhooks/safe-fetch';
import { isPrivateOrReservedIp } from '@/lib/webhooks/ssrf';
import { MEDIA_HEADER_SPECS, type MediaHeaderKind } from '@/lib/whatsapp/media-header-types';
import { MEDIA_LINK_SKIP_CODE } from '@/lib/whatsapp/send-refusal-codes';

/** Stored as the recipient's error_message. */
export const PERSON_MEDIA_MESSAGES = {
  missing: 'No picture or file link for this person',
  not_public: 'The link is not a public https address',
  redirect: 'The link redirects; use the direct link to the file',
  not_found: 'The link did not open',
  refused: 'The website refused to open the link; "Retry failed" checks it again',
  wrong_type: 'The link is not a file type this template accepts',
  too_large: 'The file is larger than WhatsApp allows',
  unreachable: 'The link could not be reached; "Retry failed" checks it again',
} as const;

const MAX_LINK_LENGTH = 1024;
const CHECK_TIMEOUT_MS = 5_000;
/** Distinct links per transaction, and how many are opened at a time. */
const CHECK_BATCH = 40;
const CHECK_PARALLEL = 4;
/** Some file hosts answer 403 to a request that does not say what it is, although Meta would get the file. */
const CHECK_HEADERS = { 'User-Agent': 'BodhinoxConnect-LinkCheck/1.0', Accept: '*/*' };
/** A link that did not answer is opened again this many times, a minute apart, before its people are failed. */
export const MAX_LINK_RECHECKS = 3;
export const LINK_RECHECK_DELAY_MS = 60_000;

/**
 * What is wrong with a link by its text alone, or null. The app's own address is refused too: a per-person link is never one
 * of our private media links, so it is never signed. Host names are checked again when the link is opened (safeFetch).
 */
export function personMediaLinkProblem(raw: string | undefined, appOrigin: string): 'missing' | 'not_public' | null {
  const value = raw?.trim();
  if (!value) return 'missing';
  if (value.length > MAX_LINK_LENGTH) return 'not_public';
  let url: URL;
  try { url = new URL(value); } catch { return 'not_public'; }
  if (url.protocol !== 'https:' || url.username || url.password || url.origin === appOrigin) return 'not_public';
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (isIP(host) ? isPrivateOrReservedIp(host) : host === 'localhost' || /\.(localhost|local|internal)$/.test(host)) return 'not_public';
  return null;
}

/** final: trying again cannot help, so "Retry failed" leaves the person out. */
export type PersonMediaCheck = { ok: true } | { ok: false; final: boolean; message: string };

/** Opens one link: public address, no redirect, a file type and size the header accepts. The file itself is not read. */
export async function checkPersonMediaLink(url: string, kind: MediaHeaderKind): Promise<PersonMediaCheck> {
  const refuse = (problem: keyof typeof PERSON_MEDIA_MESSAGES, final = true): PersonMediaCheck =>
    ({ ok: false, final, message: PERSON_MEDIA_MESSAGES[problem] });
  const res = await safeFetch(url, { method: 'GET', headers: CHECK_HEADERS }, { timeoutMs: CHECK_TIMEOUT_MS, discardBody: true });
  if (!res.ok) return res.error === 'invalid_url' || res.error === 'blocked' ? refuse('not_public') : refuse('unreachable', false);
  if (res.status >= 300 && res.status < 400) return refuse('redirect');
  if (res.status === 429 || res.status >= 500) return refuse('unreachable', false);
  // Only our own check may be turned away here, so this is not final.
  if (res.status === 401 || res.status === 403) return refuse('refused', false);
  if (res.status < 200 || res.status >= 300) return refuse('not_found');
  const spec = MEDIA_HEADER_SPECS[kind];
  // No type or length declared passes (the rule of template-header-handle): Meta applies its own limits and reports the person as failed.
  const contentType = res.contentType.split(';')[0].trim().toLowerCase();
  if (contentType && !spec.mimeTypes.includes(contentType)) return refuse('wrong_type');
  if (res.contentLength !== undefined && res.contentLength > spec.maxBytes) return refuse('too_large');
  return { ok: true };
}

/**
 * Checks every link the campaign's pending people have that was not checked yet, each distinct link once, and fails the people
 * whose link cannot be used. Run by the dispatch pass before it sends anything. `done` is false when the pass ran out of time
 * or the campaign was stopped; the next pass goes on where this one ended, because every handled row leaves the selection.
 * A link that did not answer (its host, or our own network, may be down for a moment) stays pending with one more try counted
 * on its rows. A pass opens only the links with the fewest tries: once those are done it gives `waiting`, and the caller goes
 * on with the next try later. So every link gets all its tries, however many others did not answer.
 */
export async function checkCampaignMediaLinks(
  accountId: string,
  broadcastId: string,
  kind: MediaHeaderKind,
  { deadline, assertLease, shouldStop }:
    { deadline: number; assertLease: () => void; shouldStop: () => Promise<boolean> },
): Promise<{ done: boolean; worked: boolean; stopped?: boolean; waiting?: boolean }> {
  const run = <T>(work: (tx: TenantTransaction) => Promise<T>) => withTenant({ accountId, role: 'owner' }, work, getWorkerPrisma());
  let checked = 0;
  let refused = 0;
  let unanswered = 0;
  const finish = (result: { done: boolean; stopped?: boolean; waiting?: boolean }) => {
    if (checked || unanswered) console.info('[person-media] campaign links checked', { broadcastId, checked, refused, unanswered });
    return { ...result, worked: checked > 0 };
  };
  let round: number | undefined;
  for (;;) {
    const found = await run((tx) => tx.$queryRaw<{ url: string; tries: number }[]>`
      SELECT header_media_url AS url, min(header_media_tries)::int AS tries FROM broadcast_recipients
      WHERE account_id=${accountId}::uuid AND broadcast_id=${broadcastId}::uuid AND status='pending'
        AND header_media_url IS NOT NULL AND header_media_checked_at IS NULL
      GROUP BY header_media_url ORDER BY 2, 1 LIMIT ${CHECK_BATCH}`);
    if (!found.length) return finish({ done: true });
    // The first links of this pass set its round; a later round starts a minute from now.
    const first = round === undefined;
    round ??= found[0].tries;
    const links = found.filter((row) => row.tries === round).map((row) => row.url);
    if (!links.length) return finish({ done: false, waiting: true });
    if (!first && Date.now() >= deadline) return finish({ done: false });

    const passed: string[] = [];
    const held: string[] = [];
    const failed = new Map<string, { final: boolean; message: string; urls: string[] }>();
    for (let i = 0; i < links.length; i += CHECK_PARALLEL) {
      const slice = links.slice(i, i + CHECK_PARALLEL);
      const results = await Promise.all(slice.map((url) => checkPersonMediaLink(url, kind)));
      results.forEach((result, n) => {
        if (result.ok) { passed.push(slice[n]); return; }
        if (round! < MAX_LINK_RECHECKS && result.message === PERSON_MEDIA_MESSAGES.unreachable) { held.push(slice[n]); return; }
        const group = failed.get(result.message) ?? { final: result.final, message: result.message, urls: [] };
        group.urls.push(slice[n]);
        failed.set(result.message, group);
      });
    }
    assertLease();
    await run(async (tx) => {
      if (passed.length) await tx.$executeRaw`
        UPDATE broadcast_recipients SET header_media_checked_at=now()
        WHERE account_id=${accountId}::uuid AND broadcast_id=${broadcastId}::uuid AND status='pending'
          AND header_media_checked_at IS NULL AND header_media_url = ANY(${passed}::text[])`;
      for (const group of failed.values()) await tx.$executeRaw`
        UPDATE broadcast_recipients SET status='failed', error_message=${group.message},
          error_code=${group.final ? MEDIA_LINK_SKIP_CODE : null}::int, outcome_uncertain_at=NULL
        WHERE account_id=${accountId}::uuid AND broadcast_id=${broadcastId}::uuid AND status='pending'
          AND header_media_checked_at IS NULL AND header_media_url = ANY(${group.urls}::text[])`;
      if (held.length) await tx.$executeRaw`
        UPDATE broadcast_recipients SET header_media_tries=${round! + 1}::int
        WHERE account_id=${accountId}::uuid AND broadcast_id=${broadcastId}::uuid AND status='pending'
          AND header_media_checked_at IS NULL AND header_media_url = ANY(${held}::text[])`;
    });
    const handled = links.length - held.length;
    unanswered += held.length;
    checked += handled;
    refused += handled - passed.length;
    if (await shouldStop()) return finish({ done: false, stopped: true });
  }
}
