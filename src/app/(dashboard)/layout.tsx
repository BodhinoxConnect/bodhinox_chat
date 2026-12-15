import type { Metadata, Viewport } from "next";
import { PwaClient } from "@/components/pwa/pwa-client";
import { pwaInstallEnabled, pwaMetadata, pwaViewport } from "@/lib/pwa/config";
import { DashboardShell } from "./dashboard-shell";

// Server layout whose only job is to declare "do not index" metadata
// for the authed app. robots.ts already disallows these paths at the
// crawler-level and middleware redirects unauthenticated visitors, so
// this is belt-and-suspenders — but SEO-critical if a URL ever leaks
// via a link shared externally.
const metadata: Metadata = {
  robots: {
    index: false,
    follow: false,
    nocache: true,
    googleBot: {
      index: false,
      follow: false,
      noimageindex: true,
    },
  },
};

// The installable app (v1.1-j) is offered only inside the signed-in app; both add nothing while
// PWA_INSTALL_ENABLED is off.
export function generateMetadata(): Metadata {
  return { ...metadata, ...pwaMetadata(pwaInstallEnabled()) };
}

export function generateViewport(): Viewport {
  return pwaViewport(pwaInstallEnabled());
}

export default function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <>
      <DashboardShell>{children}</DashboardShell>
      <PwaClient enabled={pwaInstallEnabled()} />
    </>
  );
}
