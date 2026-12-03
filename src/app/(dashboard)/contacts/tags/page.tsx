'use client';

import { ContactsHeader } from '@/components/contacts/contacts-header';
import { TagManager } from '@/components/settings/tag-manager';

// Contacts > Tags: the workspace's tags (create, categorise, delete). The same manager
// also sits in Settings > Fields & tags.
export default function ContactTagsPage() {
  return (
    <div className="min-w-0 space-y-5">
      <ContactsHeader />
      <div className="max-w-3xl">
        <TagManager />
      </div>
    </div>
  );
}
