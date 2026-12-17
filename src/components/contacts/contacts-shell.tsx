'use client';

// The Contacts frame: the section's tab row (All contacts, Segments, Lists, Tags, More: Custom fields,
// Companies) sits in the header like every other section's (section-tabs.tsx), then the page fills
// the frame. All contacts is itself list + detail (see app/(dashboard)/contacts/page.tsx); the other
// pages scroll in their own padded area.
import type { ReactNode } from 'react';
import { usePathname } from 'next/navigation';

export function ContactsShell({ children }: { children: ReactNode }) {
  const people = usePathname() === '/contacts';
  return (
    <div className="studio-fill bg-card flex min-h-0 min-w-0 flex-1" data-testid="contacts-shell">
      {people ? (
        <div className="flex min-h-0 min-w-0 flex-1">{children}</div>
      ) : (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">{children}</div>
      )}
    </div>
  );
}
