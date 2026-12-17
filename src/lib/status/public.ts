/**
 * What everyone may see of the status page (v1.4-n): published incidents and one yes/no hint from the health figures. Read from
 * the database at most every 15 s (hint: 60 s) per process, whatever the traffic; nothing here throws, and an error never
 * reaches a visitor. Never any tenant data, staff address or subscriber.
 */
import { getPrisma } from '@/lib/db/prisma';
import { IMPACTS, openIncidents, type Impact, type Phase, type PublicIncident, type StatusComponent } from './model';

export type PublicStatus = { unavailable: false; stale: boolean; incidents: PublicIncident[] } | { unavailable: true };
export interface BannerIncident { title: string; impact: Impact; url: '/status' }

/** One read per `ttlMs` however many callers; a failed read keeps the last good value and also waits `ttlMs`. */
function shared<T>(ttlMs: number, name: string, read: () => Promise<T>) {
  let good: { value: T } | null = null;
  let last: { at: number; ok: boolean } | null = null;
  let inFlight: Promise<void> | null = null;
  // Bumped by clear(): a read that started before a staff change never overwrites what came after it.
  let generation = 0;
  return {
    async get(): Promise<{ value: T; fresh: boolean } | null> {
      if (!last || Date.now() - last.at >= ttlMs) {
        if (!inFlight) {
          const mine = generation;
          const run: Promise<void> = read().then(
            (value) => { if (mine === generation) { good = { value }; last = { at: Date.now(), ok: true }; } },
            (error: unknown) => {
              console.error(`[status-page] ${name} read failed`, error instanceof Error ? error.name : 'unknown');
              if (mine === generation) last = { at: Date.now(), ok: false };
            },
          ).finally(() => { if (inFlight === run) inFlight = null; });
          inFlight = run;
        }
        await inFlight;
      }
      return good && { value: good.value, fresh: last?.ok === true };
    },
    /** The next call reads again; the last good value stays as the fallback. */
    clear() { generation += 1; last = null; inFlight = null; },
    reset() { generation += 1; last = null; inFlight = null; good = null; },
  };
}

interface Row {
  id: string; title: string; components: StatusComponent[]; impact: Impact; worst_impact: Impact | null; phase: Phase;
  started_at: string; resolved_at: string | null;
  updates: { id: string; phase: Phase; impact: Impact; components: StatusComponent[]; body: string; created_at: string }[] | null;
}

const incidents = shared(15_000, 'incidents', async (): Promise<PublicIncident[]> => {
  const [row] = await getPrisma().$queryRaw<{ list: Row[] }[]>`SELECT status_public() AS list`;
  return row.list.map((r) => ({
    id: r.id, title: r.title, components: r.components, impact: r.impact, worstImpact: r.worst_impact ?? r.impact, phase: r.phase,
    startedAt: r.started_at, resolvedAt: r.resolved_at,
    updates: (r.updates ?? []).map((u) => ({ id: u.id, phase: u.phase, impact: u.impact, components: u.components, body: u.body, createdAt: u.created_at })),
  }));
});
const hint = shared(60_000, 'hint', async (): Promise<boolean> => {
  const [row] = await getPrisma().$queryRaw<{ slow: boolean }[]>`SELECT status_health_hint() AS slow`;
  return row.slow === true;
});

export async function loadPublicStatus(): Promise<PublicStatus> {
  const read = await incidents.get();
  return read ? { unavailable: false, stale: !read.fresh, incidents: read.value } : { unavailable: true };
}

/** True: background work is clearly behind. Null: not known. Only a line on the page; it never opens an incident. */
export async function healthHint(): Promise<boolean | null> {
  const read = await hint.get();
  return read?.fresh ? read.value : null;
}

/** The worst open incident, newest first among equals, for the banner inside the app. */
export async function bannerIncident(): Promise<BannerIncident | null> {
  const status = await loadPublicStatus();
  if (status.unavailable) return null;
  const [worst] = openIncidents(status.incidents)
    .sort((a, b) => IMPACTS.indexOf(b.impact) - IMPACTS.indexOf(a.impact) || b.startedAt.localeCompare(a.startedAt));
  return worst ? { title: worst.title, impact: worst.impact, url: '/status' } : null;
}

/** After a staff change: this process shows it at once, the others within 15 s. */
export function forgetPublicStatus(): void { incidents.clear(); }
export function resetPublicStatusForTests(): void { incidents.reset(); hint.reset(); }
