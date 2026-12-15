// /w/<slug> layout: the frame of the account pages (AuthShell). Outside (dashboard),
// whose providers expect a session already in a workspace; the proxy sends signed-out visitors to
// login?next=/w/<slug> (src/proxy.ts). Never indexed.

import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { AuthShell } from '@/components/auth/auth-shell';

export const metadata: Metadata = {
  robots: { index: false, follow: false },
};

export default function WorkspaceLinkLayout({
  children,
}: {
  children: ReactNode;
}) {
  return <AuthShell>{children}</AuthShell>;
}
