'use client';

import { useState } from 'react';
import { Plus } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { ContactsPage } from '@/components/contacts/contacts-header';
import { CustomFieldsTab } from '@/components/contacts/custom-fields-tab';
import { useCan } from '@/hooks/use-can';

// Contacts > Custom fields: the typed custom fields as a table (admins create, edit and delete).
export default function ContactFieldsPage() {
  const t = useTranslations('Contacts.redesign');
  const ts = useTranslations('Sidebar');
  const canEditSettings = useCan('edit-settings');
  const [creating, setCreating] = useState(false);
  return (
    <ContactsPage data-support-area="contacts.fields"
      title={ts('customFields')}
      primaryAction={canEditSettings && (
          <Button onClick={() => setCreating(true)}>
            <Plus className="size-4" />
            {t('fieldsTab.newField')}
          </Button>
      )}
    >
      <CustomFieldsTab createOpen={creating} onCreateOpenChange={setCreating} />
    </ContactsPage>
  );
}
