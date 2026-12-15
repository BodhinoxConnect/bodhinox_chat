// v1.2-w4 chat frame: the visitor token, in the frame's own localStorage (the app origin), keyed per
// widget, and next to it the read marker (so a returning visitor's badge counts only new replies).
// Falls back to memory when storage is blocked. Never posted to the parent page, never in a URL.

export interface TokenStore { get(): string | null; set(token: string): void; clear(): void; readAt(): string | null; setReadAt(at: string): void }

const TOKEN = /^wv_[A-Za-z0-9_-]{43}$/;

export function createTokenStore(widgetKey: string, storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null): TokenStore {
  const name = `bnx_wc_${widgetKey}`;
  const readName = `bnx_wc_read_${widgetKey}`;
  let memory: string | null = null;
  const store = () => {
    try {
      return storage ?? (typeof localStorage === 'undefined' ? null : localStorage);
    } catch {
      return null;
    }
  };
  return {
    get() {
      try {
        const value = store()?.getItem(name) ?? memory;
        return value && TOKEN.test(value) ? value : null;
      } catch {
        return memory;
      }
    },
    set(token) {
      memory = token;
      try { store()?.setItem(name, token); } catch { /* memory only */ }
    },
    clear() {
      memory = null;
      try { store()?.removeItem(name); } catch { /* memory only */ }
    },
    readAt() {
      try { return store()?.getItem(readName) ?? null; } catch { return null; }
    },
    setReadAt(at) {
      try { store()?.setItem(readName, at); } catch { /* this visit only */ }
    },
  };
}
