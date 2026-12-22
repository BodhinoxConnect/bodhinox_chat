/** A dashboard as a file, to give to someone else or to take along to another browser. */

import { saveBlob } from '@/components/analytics/insights/csv';
import type { CardFilter, Dashboard } from '@/lib/analytics/explore/dashboard';
import { readDashboards } from '@/lib/analytics/explore/dashboard-ops';

const KIND = 'bodhinox-dashboard';
const MAX_BYTES = 300 * 1024;

/** The file is made to be given to others, so it never says who a filter was about. */
const withoutMembers = (where: CardFilter[]) => where.filter((filter) => filter.group !== 'member');

export function toFileText(board: Dashboard): string {
  const dashboard: Dashboard = {
    ...board,
    where: withoutMembers(board.where),
    cards: board.cards.map((card) => ({ ...card, where: withoutMembers(card.where) })),
    // A WhatsApp number is only known in this workspace. What was opened inside a member goes as a whole.
    bookmarks: board.bookmarks.map((b) => ({
      ...b, view: { ...b.view, number: '', where: withoutMembers(b.view.where), steps: Object.fromEntries(Object.entries(b.view.steps).filter(([, steps]) => steps.every((s) => s.filter.group !== 'member'))) },
    })),
  };
  return JSON.stringify({ kind: KIND, v: 1, dashboard }, null, 2);
}

/** Null when the text is not a dashboard. */
export function fromFileText(text: string): Dashboard | null {
  try {
    const raw = JSON.parse(text) as { kind?: unknown; v?: unknown; dashboard?: unknown } | null;
    return raw?.kind === KIND && raw.v === 1 ? readDashboards([raw.dashboard])[0] ?? null : null;
  } catch {
    return null;
  }
}

/** A name in any script, without what a file name cannot hold. */
export const stemOf = (name: string): string => name.replace(/[\\/:*?"<>|\s\p{Cc}]+/gu, ' ').replace(/^[.\s]+|[.\s]+$/g, '');

export const fileNameOf = (name: string): string => `${stemOf(name) || 'dashboard'}.dashboard.json`;

export function saveDashboardFile(board: Dashboard): void {
  saveBlob(new Blob([toFileText(board)], { type: 'application/json' }), fileNameOf(board.name));
}

/** Null when the file is too large, cannot be read or is not a dashboard. Never throws. */
export async function readDashboardFile(file: File): Promise<Dashboard | null> {
  if (file.size > MAX_BYTES) return null;
  try {
    return fromFileText(await file.text());
  } catch {
    return null;
  }
}
