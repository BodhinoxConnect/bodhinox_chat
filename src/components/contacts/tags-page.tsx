'use client';

import { useState } from 'react';
import { Plus } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { ContactsPage } from '@/components/contacts/contacts-header';
import { TagManager, useTagAccess } from '@/components/settings/tag-manager';

// Contacts > Tags: the workspace's tags as a list (add, change, delete), with Add tag as the page's
// one filled button. Settings > Fields & tags shows the same manager as a settings card.
/** `aiRemove`: AI_CONTACT_DETAILS_V2_ENABLED, read on the server; off, "AI may remove this tag" is not offered. */
export function ContactTags({ aiRemove }: { aiRemove: boolean }) {
  const ts = useTranslations('Sidebar');
  const t = useTranslations('Settings.tagsAndFields');
  const [adding, setAdding] = useState(false);
  const { canManage } = useTagAccess();
  return (
    <ContactsPage
      data-support-area="contacts.tags"
      title={ts('tags')}
      primaryAction={canManage && (
        <Button onClick={() => setAdding(true)}>
          <Plus className="size-4" aria-hidden />
          {t('addTag')}
        </Button>
      )}
    >
      <TagManager variant="page" aiRemove={aiRemove} addOpen={adding} onAddOpenChange={setAdding} />
    </ContactsPage>
  );
}
