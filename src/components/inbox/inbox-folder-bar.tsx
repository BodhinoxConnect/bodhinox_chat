'use client';

// The inbox folders as one compact row of chips with counts (ManyChat's All /
// Unassigned / Mine / Reminders / Labels / Team). Each chip only sets the list's
// existing `filter`; the counts come from the list's own counts (All,
// Unassigned, Mine) and from the folder data the inbox already loads
// (reminders, label links). No count is shown where none is known (My team).
import type { InboxFilter } from '@/lib/inbox/inbox-filters';
import { labelFilter } from '@/lib/inbox/inbox-filters';
import type { ConversationLabel, LabelLink } from '@/lib/inbox/labels';
import type { PendingReminder } from '@/components/inbox/use-inbox-folders';
import { LabelDot } from '@/components/inbox/label-picker';
import type { LabelColor } from '@/types';
import { cn } from '@/lib/utils';

export interface FolderEntry {
  value: InboxFilter;
  label: string;
  count?: number;
  color?: LabelColor;
}

export interface FolderInputs {
  names: { all: string; unassigned: string; mine: string; reminders: string; myTeam: string };
  views?: Partial<Record<'all' | 'unassigned' | 'mine', number>>;
  /** Folder data loaded (Mine, Reminders and labels are offered only with it). */
  hasFolders: boolean;
  reminders?: readonly PendingReminder[];
  labels?: readonly ConversationLabel[];
  links?: readonly LabelLink[];
  /** The caller is in a team. */
  hasTeam: boolean;
}

/** The folder chips in order, with their counts (pure, unit-tested). */
export function buildFolderEntries(input: FolderInputs): FolderEntry[] {
  const entries: FolderEntry[] = [
    { value: 'all', label: input.names.all, count: input.views?.all },
    { value: 'unassigned', label: input.names.unassigned, count: input.views?.unassigned },
  ];
  if (input.hasFolders) {
    entries.push({ value: 'mine', label: input.names.mine, count: input.views?.mine });
    entries.push({
      value: 'reminders',
      label: input.names.reminders,
      count: new Set((input.reminders ?? []).map((r) => r.conversation_id)).size,
    });
  }
  if (input.hasTeam) entries.push({ value: 'my-team', label: input.names.myTeam });
  if (input.hasFolders) {
    const perLabel = new Map<string, Set<string>>();
    for (const link of input.links ?? []) {
      const set = perLabel.get(link.label_id) ?? new Set<string>();
      set.add(link.conversation_id);
      perLabel.set(link.label_id, set);
    }
    for (const label of input.labels ?? []) {
      entries.push({ value: labelFilter(label.id), label: label.name, count: perLabel.get(label.id)?.size ?? 0, color: label.color });
    }
  }
  return entries;
}

/** The values the folder row shows (so the views menu need not repeat them). */
export function isFolderValue(entries: readonly FolderEntry[], value: InboxFilter): boolean {
  return entries.some((entry) => entry.value === value);
}

export function InboxFolderBar({
  entries,
  active,
  onPick,
  label,
  history,
}: {
  entries: readonly FolderEntry[];
  active: InboxFilter;
  onPick: (value: InboxFilter) => void;
  label: string;
  /** Chats whose reply window has closed: a place of its own, before the labels. */
  history?: { label: string; count?: number; selected: boolean; onPick: () => void };
}) {
  const chip = (key: string, text: string, count: number | undefined, on: boolean, pick: () => void, color?: LabelColor) => (
    <button
      key={key}
      type="button"
      aria-pressed={on}
      data-folder={key}
      onClick={pick}
      className={cn(
        'inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-xs font-medium whitespace-nowrap transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-1 pointer-coarse:relative pointer-coarse:h-9 pointer-coarse:after:absolute pointer-coarse:after:inset-x-0 pointer-coarse:after:-inset-y-1',
        on ? 'bg-primary/10 text-primary' : 'text-muted-foreground hover:bg-muted hover:text-foreground'
      )}
    >
      {color && <LabelDot color={color} />}
      <span className="max-w-28 truncate">{text}</span>
      {count !== undefined && <span className="tabular-nums opacity-70">{count}</span>}
    </button>
  );
  const entryChip = (entry: FolderEntry) =>
    chip(entry.value, entry.label, entry.count, !history?.selected && entry.value === active, () => onPick(entry.value), entry.color);
  return (
    <div
      role="group"
      aria-label={label}
      data-inbox-folders
      data-support-area="inbox.folder-bar"
      // Scrolls sideways; the right edge fades so a chip cut by the edge reads as "more this way".
      className="-mx-1 flex min-w-0 items-center gap-1 overflow-x-auto px-1 pe-6 [mask-image:linear-gradient(to_right,black_calc(100%-28px),transparent)] [scrollbar-width:none]"
    >
      {entries.filter((entry) => !entry.color).map(entryChip)}
      {history && chip('history', history.label, history.count, history.selected, history.onPick)}
      {entries.filter((entry) => entry.color).map(entryChip)}
    </div>
  );
}
