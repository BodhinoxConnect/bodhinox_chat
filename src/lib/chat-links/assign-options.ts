// The member-or-team choice of tracked chat links and campaign replies, as the browser shows and sends it. No server imports.
import { authFetch } from '@/lib/auth/client';
import type { AccountMember } from '@/types';

type AssignTo = { mode: 'member'; user_id: string } | { mode: 'team'; team_id: string };

/** Who may get chats: `value` is 'member:<user id>' or 'team:<team id>'. */
export interface AssignOption { value: string; name: string; kind: 'member' | 'team' }

export const assignValue = (to: AssignTo | null | undefined) => !to ? '' : to.mode === 'member' ? `member:${to.user_id}` : `team:${to.team_id}`;
export function assignBody(value: string): AssignTo | null {
  const id = value.slice(value.indexOf(':') + 1);
  return !value ? null : value.startsWith('team:') ? { mode: 'team', team_id: id } : { mode: 'member', user_id: id };
}

/** The workspace's teammates who can have chats, then its teams (pure). */
export const assignOptions = (members: Pick<AccountMember, 'user_id' | 'full_name' | 'email' | 'role'>[], teams: { id: string; name: string }[]): AssignOption[] => [
  ...members.filter((m) => m.role !== 'viewer').map((m) => ({ value: `member:${m.user_id}`, name: m.full_name || m.email || m.user_id, kind: 'member' as const })),
  ...teams.map((team) => ({ value: `team:${team.id}`, name: team.name, kind: 'team' as const })),
];

/** The workspace's members and teams. Without them a form still opens; a saved choice keeps its name. */
export async function loadAssignOptions(): Promise<AssignOption[]> {
  const read = async (url: string) => { const res = await authFetch(url, { cache: 'no-store' }); return res.ok ? res.json() : {}; };
  const [{ members = [] }, { teams = [] }] = await Promise.all([read('/api/account/members'), read('/api/teams')]);
  return assignOptions(members, teams);
}
