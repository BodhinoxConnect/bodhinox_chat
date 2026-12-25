import type { Metadata, Viewport } from "next";
import { notFound } from "next/navigation";
import { getLocale } from "next-intl/server";
import { PushDeviceClaim } from "@/components/notifications/push-device-claim";
import { PwaClient } from "@/components/pwa/pwa-client";
import { foreignPageHost } from "@/lib/commerce/shop-page-host";
import { baseLocale } from "@/lib/i18n/locales";
import { pushPreviewEnabled } from "@/lib/notifications/push-preview";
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
export async function generateMetadata(): Promise<Metadata> {
  if (!pwaInstallEnabled()) return metadata;
  return { ...metadata, ...pwaMetadata(true, baseLocale(await getLocale())) };
}

export function generateViewport(): Viewport {
  return pwaViewport(pwaInstallEnabled());
}

export default async function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  // v1.4-f: the proxy answers 404 for the app on a shop's own address, but paths ending in .png and the like skip it.
  if ((await foreignPageHost()) !== null) notFound();
  return (
    <>
      <DashboardShell>{children}</DashboardShell>
      <PwaClient enabled={pwaInstallEnabled()} />
      {pushPreviewEnabled() && <PushDeviceClaim />}
    </>
  );
}
