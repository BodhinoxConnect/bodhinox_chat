// The support team roster from the SOP support app (POST <SUPPORT_LINK_URL>/link/v1/team, signed with
// chat's outbound secret; docs/support-link/support-link-v1.md) for the platform console. Staff data only:
// name, staff email, Quality Hub role and status, support role, two-step on or off (a boolean, never MFA
// material) and ticket counts. Checked field by field: unknown keys are dropped, a bad optional field
// becomes null (or 0 for a count), a member without a valid ref or name is skipped. Cached 30 s per
// process; null when the link is off, unreachable or answers something unexpected. Logs carry a code only.
// The email is returned here; the console loader removes it for roles without the 'support' permission.

import { postSigned, linkConfig } from './sign';
import { isoTime, label } from './tickets';

export type SopHubRole = 'tester' | 'admin';
export type SopHubStatus = 'pending' | 'approved' | 'rejected' | 'disabled';
export type SopSupportRole = 'agent' | 'lead' | 'admin';

export interface SopTeamMember {
  ref: string; name: string; email: string | null; hubRole: SopHubRole | null; hubStatus: SopHubStatus | null;
  supportRole: SopSupportRole | null; tester: boolean; active: boolean; away: boolean; mfa: boolean;
  open: number; retest: number; solvedWeek: number;
}
export interface SopTeam { members: SopTeamMember[]; generatedAt: string }

export const TEAM_CACHE_MS = 30_000;
const MAX_MEMBERS = 500;
const MAX_BYTES = 1024 * 1024;
let cache: { at: number; value: SopTeam | null } | null = null;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL = /^[^\s@<>"]{1,64}@[^\s@<>"]{1,189}$/;
const oneOf = <T extends string>(v: unknown, list: readonly string[]): T | null => (typeof v === 'string' && list.includes(v) ? (v as T) : null);
const count = (v: unknown): number => (Number.isSafeInteger(v) && (v as number) >= 0 ? (v as number) : 0);

/** One member, field by field; null without a valid ref and name. */
export function parseSopTeamMember(v: unknown): SopTeamMember | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const name = label(o.name, 120);
  if (typeof o.ref !== 'string' || !UUID.test(o.ref) || !name) return null;
  return {
    ref: o.ref.toLowerCase(), name,
    email: typeof o.email === 'string' && o.email.length <= 254 && EMAIL.test(o.email) ? o.email.toLowerCase() : null,
    hubRole: oneOf<SopHubRole>(o.hub_role, ['tester', 'admin']),
    hubStatus: oneOf<SopHubStatus>(o.hub_status, ['pending', 'approved', 'rejected', 'disabled']),
    supportRole: oneOf<SopSupportRole>(o.support_role, ['agent', 'lead', 'admin']),
    tester: o.tester === true, active: o.active === true, away: o.away === true, mfa: o.mfa === true,
    open: count(o.open), retest: count(o.retest), solvedWeek: count(o.solved_week),
  };
}

/** The answer; null when it is not the contract's shape. */
export function parseSopTeam(v: unknown): SopTeam | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if (!Array.isArray(o.members)) return null;
  const members = o.members.slice(0, MAX_MEMBERS).flatMap((m) => {
    const p = parseSopTeamMember(m);
    return p ? [p] : [];
  });
  return { members, generatedAt: isoTime(o.generated_at) ?? new Date().toISOString() };
}

export async function fetchSopTeam(env: Record<string, string | undefined> = process.env, now = Date.now()): Promise<SopTeam | null> {
  if (cache && now - cache.at < TEAM_CACHE_MS) return cache.value;
  const cfg = linkConfig(env);
  let value: SopTeam | null = null;
  if (cfg.outbound) {
    try {
      const res = await postSigned(cfg, '/link/v1/team', '{}');
      const length = Number(res.headers.get('content-length'));
      if (res.ok && !(Number.isFinite(length) && length > MAX_BYTES)) value = parseSopTeam(await res.json().catch(() => null));
      else await res.arrayBuffer().catch(() => undefined);
      if (!value) console.warn(`support-link: team refused http_${res.status}`);
    } catch {
      console.warn('support-link: team unreachable');
    }
  }
  cache = { at: now, value };
  return value;
}

/** Tests: drop the cached answer. */
export function resetTeamCache(): void {
  cache = null;
}
