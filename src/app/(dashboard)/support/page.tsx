"use client";

import { Suspense } from "react";
import { PageLoading } from "@/components/ui/page-loading";
import { SupportCenter } from "@/components/support-center/support-center";

// /support: Khaga Support in full (src/components/support-center/support-center.tsx). Any signed-in
// member, like /api/support; the sidebar's Support row still opens the panel, whose expand buttons land here.
export default function SupportPage() {
  return (
    <div data-support-area="support.page" className="flex h-full min-h-[28rem] flex-col">
      <Suspense fallback={<PageLoading />}>
        <SupportCenter />
      </Suspense>
    </div>
  );
}
