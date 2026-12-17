/**
 * The status page's fixed lists and arithmetic (v1.4-n). Pure: safe in the browser, the server and the worker.
 * The lists repeat the checks of migration 20270224100000_status_page_tables.
 */
export const STATUS_COMPONENTS = ['app', 'whatsapp', 'instagram', 'web_chat', 'automations', 'shop', 'api'] as const;
export type StatusComponent = (typeof STATUS_COMPONENTS)[number];
/** Least to worst. */
export const IMPACTS = ['degraded', 'partial_outage', 'major_outage'] as const;
export type Impact = (typeof IMPACTS)[number];
export type ComponentState = 'operational' | Impact;
export const PHASES = ['investigating', 'identified', 'monitoring', 'resolved'] as const;
export type Phase = (typeof PHASES)[number];
export const STATUS_LIMITS = { titleMin: 3, title: 120, body: 1000, startedDaysAgo: 7 } as const;
export const HISTORY_DAYS = 90;
const DAY_MS = 86_400_000;

export interface PublicIncident {
  id: string;
  title: string;
  /** The parts affected now (the last update's). */
  components: StatusComponent[];
  /** The impact now (the last update's). */
  impact: Impact;
  /** The worst impact it ever had. */
  worstImpact: Impact;
  phase: Phase;
  startedAt: string;
  resolvedAt: string | null;
  /** Newest first. impact and components: what was affected from that update on. */
  updates: { id: string; phase: Phase; impact: Impact; components: StatusComponent[]; body: string; createdAt: string }[];
}

export const worstImpact = (impacts: readonly Impact[]): Impact | null =>
  impacts.reduce<Impact | null>((worst, x) => (worst === null || IMPACTS.indexOf(x) > IMPACTS.indexOf(worst) ? x : worst), null);

export const openIncidents = (incidents: readonly PublicIncident[]): PublicIncident[] => incidents.filter((i) => !i.resolvedAt);

/** The state of one part of the product: the worst current impact of the open incidents that name it. */
export function componentState(key: StatusComponent, incidents: readonly PublicIncident[]): ComponentState {
  return worstImpact(openIncidents(incidents).filter((i) => i.components.includes(key)).map((i) => i.impact)) ?? 'operational';
}

export function overallState(incidents: readonly PublicIncident[]): ComponentState {
  return worstImpact(openIncidents(incidents).map((i) => i.impact)) ?? 'operational';
}

/** Every part the incident named at any time. */
export const affectedComponents = (incident: PublicIncident): StatusComponent[] =>
  STATUS_COMPONENTS.filter((key) => incident.components.includes(key) || incident.updates.some((u) => u.components.includes(key)));

/**
 * What an incident did to one part: each update counts from its own time (the first from the incident's start) to the next one, with
 * its own parts and impact. So a part that recovered early keeps its days, and one added late is not marked from the start.
 */
function spans(key: StatusComponent, incident: PublicIncident): { from: string; to: string | null; impact: Impact }[] {
  const updates = [...incident.updates].reverse();
  return updates.map((u, n) => ({ u, from: n ? u.createdAt : incident.startedAt, to: updates[n + 1]?.createdAt ?? incident.resolvedAt }))
    .filter(({ u }) => u.components.includes(key)).map(({ u, from, to }) => ({ from, to, impact: u.impact }));
}

/** 90 UTC days, oldest first; null = no incident posted for that day. */
export function componentHistory(key: StatusComponent, incidents: readonly PublicIncident[], now: Date = new Date()): { day: string; impact: Impact | null }[] {
  const today = Math.floor(now.getTime() / DAY_MS);
  const dayOf = (iso: string) => Math.floor(new Date(iso).getTime() / DAY_MS);
  const mine = incidents.flatMap((i) => spans(key, i)).map((s) => ({ from: dayOf(s.from), to: s.to ? dayOf(s.to) : today, impact: s.impact }));
  return Array.from({ length: HISTORY_DAYS }, (_, n) => {
    const day = today - (HISTORY_DAYS - 1) + n;
    return {
      day: new Date(day * DAY_MS).toISOString().slice(0, 10),
      impact: worstImpact(mine.filter((i) => i.from <= day && day <= i.to).map((i) => i.impact)),
    };
  });
}
