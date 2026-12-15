'use client';

import { useTranslations } from 'next-intl';
import { ContactsPage } from '@/components/contacts/contacts-header';
import { TagManager } from '@/components/settings/tag-manager';

// Contacts > Tags: the workspace's tags (create, categorise, delete). The same manager
// also sits in Settings > Fields & tags.
export default function ContactTagsPage() {
  const ts = useTranslations('Sidebar');
  return (
    <ContactsPage data-support-area="contacts.tags" title={ts('tags')}>
      <div className="max-w-3xl">
        <TagManager />
      </div>
    </ContactsPage>
  );
}
