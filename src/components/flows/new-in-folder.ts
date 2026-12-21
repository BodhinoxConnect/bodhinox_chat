import type { Channel } from "@/types";

/**
 * The folder a new automation is filed in: the folder picked in My Automations' rail, when the new flow is on
 * that folder's channel (folders hold flows of one channel). "All" and "No folder" file nothing.
 */
export function newAutomationFolder(args: {
  foldersOn: boolean;
  folderFilter: string;
  folderChannel: Channel | null;
  channel: Channel;
}): string | null {
  const { foldersOn, folderFilter, folderChannel, channel } = args;
  if (!foldersOn || folderChannel !== channel) return null;
  return folderFilter === "all" || folderFilter === "none" ? null : folderFilter;
}

/**
 * Whether the empty list is an empty folder (show "Create automation") rather than filters hiding rows.
 * Only the folder is picked: no search, status or trigger filter, and the tab shows flows.
 */
export function isEmptyFolderView(args: {
  folderId: string | null;
  query: string;
  statusFilter: string;
  triggerFilter: string;
  kindTab: string;
}): boolean {
  return args.folderId !== null && args.query.trim() === "" && args.statusFilter === "all"
    && args.triggerFilter === "all" && (args.kindTab === "all" || args.kindTab === "flow");
}
