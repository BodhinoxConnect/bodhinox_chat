// v2.3-g: when the AI is about to answer on Messenger for the first time, and the instruction that makes an agent say
// that it is an automated assistant. The instruction names Messenger, so the agent's other channels keep their opening.
import { authFetch } from '@/lib/auth/client';
import { coveringAgents, type AiChannelsView } from '@/lib/ai/agent-accounts-view';

/** The agents that start answering on Messenger with this change; [] when none does, or the AI answers there already. */
export function startsOnMessenger(view: AiChannelsView, change: { on: true } | { agentId: string }): string[] {
  const chosen = new Set(view.accounts.filter((a) => a.channel === 'messenger' && a.connection !== 'disconnected')
    .flatMap((a) => coveringAgents(view, a).map((agent) => agent.id)));
  if ('on' in change) return view.messenger?.on ? [] : [...chosen];
  return view.messenger?.on && !chosen.size ? [change.agentId] : [];
}

/** The words around the admin's text, the longer side: how an instruction is recognised after the text was changed. */
export const noticeMarker = (instruction: (text: string) => string): string =>
  instruction('\u0001').split('\u0001').map((part) => part.trim()).sort((a, b) => b.length - a.length)[0];

type Agent = { id: string; name: string; instructions: string | null };

/** Those of the agents whose instructions do not have the line yet. `marker`: noticeMarker(). */
export async function agentsWithoutNotice(ids: string[], marker: string): Promise<Agent[]> {
  const res = await authFetch('/api/ai/agents', { cache: 'no-store' });
  if (!res.ok) throw new Error('agents');
  const { agents = [] } = (await res.json()) as { agents?: Agent[] };
  return agents.filter((a) => ids.includes(a.id) && !a.instructions?.includes(marker));
}

export const withNotice = (instructions: string | null, line: string) => [instructions?.trim(), line].filter(Boolean).join('\n\n');

/** Adds the line to each agent; throws with the server's words when one is refused (the instructions got too long, say). */
export async function addNotice(agents: Agent[], line: string): Promise<void> {
  for (const agent of agents) {
    const res = await authFetch(`/api/ai/agents/${agent.id}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ instructions: withNotice(agent.instructions, line) }),
    });
    if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error ?? '');
  }
}
