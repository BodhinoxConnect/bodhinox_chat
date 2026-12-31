// A03 (196): the member's views in groups for the menus: their own, the team's, then one group for each folder.
import type { SavedFilter } from '@/lib/inbox/saved-filters';

export interface ViewGroup {
  key: string;
  kind: 'mine' | 'team' | 'folder';
  /** The folder's name, as its first view writes it; null for the two others. */
  folder: string | null;
  views: SavedFilter[];
}

const folderKey = (folder: string) => folder.toLocaleLowerCase();

export function groupViews(views: readonly SavedFilter[]): ViewGroup[] {
  const folders = new Map<string, ViewGroup>();
  for (const view of views) {
    if (!view.folder) continue;
    const key = folderKey(view.folder);
    const group = folders.get(key) ?? { key: `folder:${key}`, kind: 'folder' as const, folder: view.folder, views: [] };
    group.views.push(view);
    folders.set(key, group);
  }
  const loose = views.filter((view) => !view.folder);
  const groups: ViewGroup[] = [
    { key: 'mine', kind: 'mine', folder: null, views: loose.filter((view) => !view.shared) },
    { key: 'team', kind: 'team', folder: null, views: loose.filter((view) => view.shared) },
    ...[...folders.values()].sort((a, b) => a.folder!.localeCompare(b.folder!)),
  ];
  return groups.filter((group) => group.views.length > 0);
}

/** Every folder name in use, each once. */
export function viewFolders(views: readonly SavedFilter[]): string[] {
  return groupViews(views).flatMap((group) => (group.folder ? [group.folder] : []));
}

/** What the member may do with one view; null is a new one. The server checks the same again. */
export function viewActions(view: SavedFilter | null, rights: { canShare: boolean; canSetDefault: boolean }) {
  // The team default is changed by admins only, also its own maker's.
  const locked = view?.is_default === true && !rights.canSetDefault;
  const own = !view || view.mine === true;
  return {
    edit: !view || view.can_edit === true,
    /** The choice "Only me" or "Whole team" is offered. */
    share: own && !locked && (rights.canShare || view?.shared === true),
    /** "Whole team" may be picked; a maker who became a viewer can only take it back. */
    pickTeam: rights.canShare,
    setDefault: view !== null && rights.canSetDefault,
    remove: view !== null && !locked && (view.mine === true || view.can_edit === true),
  };
}
