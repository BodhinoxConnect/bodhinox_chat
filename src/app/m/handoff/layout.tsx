// The frame of the phone app's hand-off pages: our name and nothing else. No menu, no link to any other page and no word
// about plans or prices may ever be added here or below; e2e/mobile-handoff.spec.ts checks it.
import type { Metadata } from 'next';
import type { ReactNode } from 'react';

export const metadata: Metadata = {
  // The address holds a one-time code (src/proxy.ts sends the header too).
  referrer: 'no-referrer',
  robots: { index: false, follow: false },
};

export default function HandoffLayout({ children }: { children: ReactNode }) {
  return (
    <main className="mx-auto flex min-h-screen max-w-sm flex-col items-center justify-center gap-4 px-6 py-10 text-center">
      <p className="text-muted-foreground text-sm font-medium">Bodhinox Connect</p>
      {children}
    </main>
  );
}
