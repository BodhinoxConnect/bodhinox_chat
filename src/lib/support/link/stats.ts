// Live ticket counts from the SOP support app (POST <SUPPORT_LINK_URL>/link/v1/stats, signed with chat's
// outbound secret) for the platform console. Counts only (no ticket text, requester or agent details).
// Cached 60 s per process; null when the link is off, unreachable or answers something unexpected (the
// console then shows chat's own projection counts with a "Live stats unavailable" note).

import { postSigned, linkConfig } from './sign';

export interface SopStats {
  new_unassigned: number; open: number; pending: number; on_hold: number; breaching: number; solved_today: number;
  median_first_response_7d_min: number | null; csat_pct_30d: number | null;
  workspaces: { account_id: string; open: number; breaching: number }[];
  generated_at: string;
}

export const STATS_CACHE_MS = 60_000;
let cache: { at: number; value: SopStats | null } | null = null;

const count = (v: unknown): number | undefined => (Number.isSafeInteger(v) && (v as number) >= 0 ? (v as number) : undefined);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The SOP answer checked field by field; null when any headline field is missing or of the wrong type. */
export function parseSopStats(v: unknown): SopStats | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const fields = ['new_unassigned', 'open', 'pending', 'on_hold', 'breaching', 'solved_today'] as const;
  const values = fields.map((f) => count(o[f]));
  if (values.some((x) => x === undefined)) return null;
  const optional = (x: unknown) => (x === null || x === undefined ? null : typeof x === 'number' && Number.isFinite(x) && x >= 0 ? x : undefined);
  const median = optional(o.median_first_response_7d_min);
  const csat = optional(o.csat_pct_30d);
  if (median === undefined || csat === undefined) return null;
  const workspaces = Array.isArray(o.workspaces) ? o.workspaces.slice(0, 1000).flatMap((w) => {
    const r = w as Record<string, unknown> | null;
    const open = count(r?.open), breaching = count(r?.breaching);
    return r && typeof r.account_id === 'string' && UUID.test(r.account_id) && open !== undefined && breaching !== undefined
      ? [{ account_id: r.account_id.toLowerCase(), open, breaching }] : [];
  }) : [];
  const [newUnassigned, open, pending, onHold, breaching, solvedToday] = values as number[];
  return {
    new_unassigned: newUnassigned, open, pending, on_hold: onHold, breaching, solved_today: solvedToday,
    median_first_response_7d_min: median, csat_pct_30d: csat, workspaces,
    generated_at: typeof o.generated_at === 'string' && !Number.isNaN(new Date(o.generated_at).getTime())
      ? new Date(o.generated_at).toISOString() : new Date().toISOString(),
  };
}

export async function fetchSopStats(env: Record<string, string | undefined> = process.env, now = Date.now()): Promise<SopStats | null> {
  if (cache && now - cache.at < STATS_CACHE_MS) return cache.value;
  const cfg = linkConfig(env);
  let value: SopStats | null = null;
  if (cfg.outbound) {
    try {
      const res = await postSigned(cfg, '/link/v1/stats', '{}');
      const length = Number(res.headers.get('content-length'));
      if (res.ok && !(Number.isFinite(length) && length > 1024 * 1024)) value = parseSopStats(await res.json());
      else await res.arrayBuffer().catch(() => undefined);
      if (!value) console.warn(`support-link: stats refused http_${res.status}`);
    } catch {
      console.warn('support-link: stats unreachable');
    }
  }
  cache = { at: now, value };
  return value;
}

/** Tests: drop the cached answer. */
export function resetStatsCache(): void {
  cache = null;
}
