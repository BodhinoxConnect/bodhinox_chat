// v1.2-w4 chat frame: the parent page's origin, from the '#o=' fragment the loader puts on the frame
// URL. Accepted only as a bare http(s) origin on the default port whose host is on the widget's allowed domains; every
// message to the parent uses it as targetOrigin, and only messages from window.parent with exactly
// that origin are read.
import { hostAllowed } from '@/lib/webchat/page-url';
import { parseParentMessage, protocolMessage, type FrameMessage, type ParentMessage } from '@/lib/webchat/widget-protocol';

export function parentOriginFromHash(hash: string, allowedDomains: readonly string[]): string | null {
  if (typeof hash !== 'string' || !hash.startsWith('#o=') || hash.length > 600) return null;
  let value: string;
  try {
    value = decodeURIComponent(hash.slice(3));
  } catch {
    return null;
  }
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    if (url.port || url.origin !== value) return null;
    return hostAllowed(url.hostname, allowedDomains) ? url.origin : null;
  } catch {
    return null;
  }
}

type Body<T> = T extends unknown ? Omit<T, 'source' | 'v'> : never;

export interface ParentBridge {
  post(message: Body<FrameMessage>): void;
  listen(handler: (message: ParentMessage) => void): () => void;
}

export function createParentBridge(win: Window, parentOrigin: string): ParentBridge {
  return {
    post(message) {
      try { win.parent.postMessage(protocolMessage(message), parentOrigin); } catch { /* parent gone */ }
    },
    listen(handler) {
      const onMessage = (event: MessageEvent) => {
        if (event.source !== win.parent || event.origin !== parentOrigin) return;
        const message = parseParentMessage(event.data);
        if (message) handler(message);
      };
      win.addEventListener('message', onMessage);
      return () => win.removeEventListener('message', onMessage);
    },
  };
}

/** The page_url POST session stores: parent origin + path + the utm_* query rebuilt from the init message. */
export function pageUrlFor(parentOrigin: string, init: Extract<ParentMessage, { type: 'init' }>): string {
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(init.utm)) if (value) query.set(`utm_${name}`, value);
  const search = query.toString();
  return `${parentOrigin}${init.path}${search ? `?${search}` : ''}`;
}
