// The chats kept in tabs (A03, 205): only their ids, in this browser tab, per member, workspace and inbox.
export const TABS_MAX = 6;
const PREFIX = 'inbox:tabs:';
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export const chatTabsKey = (accountId: string, userId: string, scope: string) => `${PREFIX}${accountId}:${userId}:${scope}`;

export function readChatTabs(key: string): string[] {
  try {
    const stored: unknown = JSON.parse(sessionStorage.getItem(key) ?? '[]');
    if (!Array.isArray(stored)) return [];
    return [...new Set(stored.filter((id): id is string => typeof id === 'string' && UUID.test(id)))].slice(0, TABS_MAX);
  } catch {
    return [];
  }
}

export function storeChatTabs(key: string, ids: readonly string[]): void {
  try {
    if (ids.length) sessionStorage.setItem(key, JSON.stringify(ids));
    else sessionStorage.removeItem(key);
  } catch {
    // Storage blocked: the tabs last until the page is loaded again.
  }
}

/** Called on sign-out: the next person may be someone else. */
export function forgetChatTabs(): void {
  try {
    for (const key of Object.keys(sessionStorage)) if (key.startsWith(PREFIX)) sessionStorage.removeItem(key);
  } catch {
    // Storage blocked: nothing was kept.
  }
}

/** The tab to show when this one closes: the next one, else the one before; null for the last. */
export function neighbourTab(ids: readonly string[], id: string): string | null {
  const at = ids.indexOf(id);
  return at < 0 ? null : ids[at + 1] ?? ids[at - 1] ?? null;
}
