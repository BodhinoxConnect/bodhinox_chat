'use client';

import { useState } from 'react';
import { Plus } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { ContactsPage } from '@/components/contacts/contacts-header';
import { TagManager } from '@/components/settings/tag-manager';

// Contacts > Tags: the workspace's tags as a list (add, categorise, delete), with Add tag as the page's
// one filled button. Settings > Fields & tags shows the same manager as a settings card.
export default function ContactTagsPage() {
  const ts = useTranslations('Sidebar');
  const t = useTranslations('Settings.tagsAndFields');
  const [adding, setAdding] = useState(false);
  return (
    <ContactsPage
      data-support-area="contacts.tags"
      title={ts('tags')}
      primaryAction={
        <Button onClick={() => setAdding(true)}>
          <Plus className="size-4" aria-hidden />
          {t('addTag')}
        </Button>
      }
    >
      <div className="max-w-3xl space-y-5">
        <TagManager variant="page" addOpen={adding} onAddOpenChange={setAdding} />
      </div>
    </ContactsPage>
  );
}
