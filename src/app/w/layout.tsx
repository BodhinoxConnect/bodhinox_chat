// /w/<slug> layout: the centered card shell the join and login pages use. Outside (dashboard),
// whose providers expect a session already in a workspace; the proxy sends signed-out visitors to
// login?next=/w/<slug> (src/proxy.ts). Never indexed.

import type { Metadata } from 'next';
import type { ReactNode } from 'react';

export const metadata: Metadata = {
  robots: { index: false, follow: false },
};

export default function WorkspaceLinkLayout({ children }: { children: ReactNode }) {
  return <div className="flex min-h-screen items-center justify-center bg-background px-4">{children}</div>;
}
