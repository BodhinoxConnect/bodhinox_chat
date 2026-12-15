'use client';

import { useState } from 'react';
import { Pencil, Plus, Trash2 } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { GroupedListRow } from '@/components/ui/grouped-list';
import { PageLoading } from '@/components/ui/page-loading';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { useCan } from '@/hooks/use-can';
import { useCustomFields, type CustomFieldSummary } from '@/components/contacts/contacts-client';
import { FieldDialog, deleteField, deleteFieldWarning } from '@/components/contacts/custom-fields-tab';
import { SettingsBlock, SettingsGroup, SettingsMoreMenu } from './settings-row';

/**
 * Settings → Custom Fields card. Manages the account-wide custom
 * contact field catalogue as rows (the same fields the Contacts page
 * shows as a table). "Add field" sits in the card header like the other
 * cards on Fields & tags; each row's "..." menu edits or deletes (the same
 * field dialog and /api/custom-fields calls). Writes are admin-gated by the
 * caller and enforced by `custom_fields` RLS.
 */
export function CustomFieldsSettings() {
  const t = useTranslations('Settings.tagsAndFields');
  const tf = useTranslations('Contacts.redesign');
  const confirm = useConfirm();
  const canEdit = useCan('edit-settings');
  const { fields, loading, reload } = useCustomFields();
  const [sheet, setSheet] = useState<{ field: CustomFieldSummary | null } | null>(null);
  const [busy, setBusy] = useState(false);

  const typeName = (field: CustomFieldSummary) => tf(`fieldsTab.types.${field.field_type}`);

  async function remove(field: CustomFieldSummary) {
    const ok = await confirm({
      title: tf('fieldsTab.deleteTitle', { name: field.field_name }),
      body: deleteFieldWarning(field, tf),
      confirmLabel: tf('fieldsTab.delete'),
      destructive: true,
    });
    if (!ok) return;
    setBusy(true);
    const deleted = await deleteField(field, tf);
    setBusy(false);
    if (deleted) await reload();
  }

  return (
    <SettingsGroup
      title={t('fieldsTitle')}
      footer={t('fieldsDesc')}
      action={canEdit && !loading ? (
        <Button type="button" size="sm" variant="outline" className="min-h-11 sm:min-h-8" onClick={() => setSheet({ field: null })}>
          <Plus className="size-4" aria-hidden />
          {tf('fieldsTab.newField')}
        </Button>
      ) : undefined}
    >
      {loading ? (
        <SettingsBlock><PageLoading rows={3} /></SettingsBlock>
      ) : (
        <>
          {fields.length === 0 && (
            <GroupedListRow title={<span className="text-muted-foreground">{tf('fieldsTab.emptyTitle')}</span>} />
          )}
          {fields.map((f) => (
            <GroupedListRow
              key={f.id}
              title={<span className="font-medium">{f.field_name}</span>}
              subtitle={[
                typeName(f),
                f.field_type === 'choice' ? f.choices.join(', ') : null,
                tf('fieldsTab.contacts', { count: f.filled }),
              ].filter(Boolean).join(' · ')}
              trailing={canEdit ? (
                <SettingsMoreMenu
                  label={tf('fieldsTab.moreFor', { name: f.field_name })}
                  actions={[
                    { label: tf('fieldsTab.edit'), icon: Pencil, disabled: busy, onSelect: () => setSheet({ field: f }) },
                    { label: tf('fieldsTab.delete'), icon: Trash2, destructive: true, disabled: busy, onSelect: () => void remove(f) },
                  ]}
                />
              ) : undefined}
              className="py-1.5"
            />
          ))}
        </>
      )}
      {sheet && (
        <FieldDialog
          field={sheet.field}
          onClose={() => setSheet(null)}
          onSaved={async () => {
            setSheet(null);
            await reload();
          }}
        />
      )}
    </SettingsGroup>
  );
}
