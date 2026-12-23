'use client';

// The workspace's custom contact fields as rows: name, type (text, number,
// date or choice), the choices, and how many contacts have a value. Admins
// create, rename, change a choice field's choices and delete; the type is
// fixed once a field exists. Shown on Contacts > Custom fields and in
// Settings. Writes go through /api/custom-fields (src/lib/contacts/custom-fields.ts).
import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';
import { CalendarDays, FileText, Hash, ListChecks, Loader2, Pencil, Plus, Trash2, Type, type LucideIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import { DropdownMenuItem, DropdownMenuSeparator } from '@/components/ui/dropdown-menu';
import { authFetch } from '@/lib/auth/client';
import { CUSTOM_FIELD_TYPES, MAX_FIELD_NAME, checkChoices, parseChoices, type CustomFieldType } from '@/lib/contacts/custom-field-types';
import { useCan } from '@/hooks/use-can';
import { cn } from '@/lib/utils';
import { useCustomFields, type CustomFieldSummary } from './contacts-client';
import { DeletePicture, ManageGroup, ManageRow } from './manage-rows';
import { AskWindow } from './profile-section';
import { OptionSelect } from '@/components/ui/option-select';
import { EmptyState } from '@/components/ui/empty-state';
import { InlineError } from '@/components/ui/inline-error';
import { PageLoading } from '@/components/ui/page-loading';

const TYPE_ICON = { text: Type, number: Hash, date: CalendarDays, choice: ListChecks } satisfies Record<CustomFieldType, LucideIcon>;

export function CustomFieldsTab({ createOpen, onCreateOpenChange, onCount }: {
  /** The new-field dialog, opened by the page header's button; without these the tab shows its own button. */
  createOpen?: boolean;
  onCreateOpenChange?: (open: boolean) => void;
  onCount?: (count: number) => void;
}) {
  const t = useTranslations('Contacts.redesign');
  const canEdit = useCan('edit-settings');
  const { fields, loading, failed, reload } = useCustomFields();
  const [editing, setEditing] = useState<{ field: CustomFieldSummary | null } | null>(null);
  const [deleting, setDeleting] = useState<CustomFieldSummary | null>(null);
  const [busy, setBusy] = useState(false);
  const controlled = onCreateOpenChange !== undefined;
  const dialog = editing ?? (createOpen ? { field: null } : null);
  const setDialog = (next: { field: CustomFieldSummary | null } | null) => {
    if (!next) {
      setEditing(null);
      onCreateOpenChange?.(false);
    } else if (next.field === null && controlled) onCreateOpenChange(true);
    else setEditing(next);
  };

  useEffect(() => {
    if (!loading && !failed) onCount?.(fields.length);
  }, [loading, failed, fields.length, onCount]);

  const typeName = (type: CustomFieldType) => t(`fieldsTab.types.${type}`);

  async function remove() {
    if (!deleting) return;
    setBusy(true);
    const ok = await deleteField(deleting, t);
    setBusy(false);
    if (!ok) return;
    setDeleting(null);
    await reload();
  }

  return (
    <div className="space-y-4" data-support-area="contacts.fields.table">
      {!controlled && canEdit && (
        <div className="flex justify-end">
          <Button onClick={() => setDialog({ field: null })}>
            <Plus className="size-4" />
            {t('fieldsTab.newField')}
          </Button>
        </div>
      )}
      {loading ? (
        <PageLoading rows={4} />
      ) : failed && fields.length === 0 ? (
        <InlineError onRetry={() => void reload()} />
      ) : fields.length === 0 ? (
        <EmptyState
          icon={FileText}
          title={t('fieldsTab.emptyTitle')}
          body={t('fieldsTab.emptyText')}
          className="py-16"
          action={canEdit && (
            <Button variant="outline" onClick={() => setDialog({ field: null })}>
              <Plus className="size-4" />
              {t('fieldsTab.newField')}
            </Button>
          )}
        />
      ) : (
        <>
          <ManageGroup aria-label={t('tabs.fields')}>
            {fields.map((f) => {
              const Icon = TYPE_ICON[f.field_type];
              const detail = f.field_type === 'choice' ? `${typeName(f.field_type)} · ${f.choices.join(', ')}` : typeName(f.field_type);
              return (
                <ManageRow
                  key={f.id}
                  icon={<Icon />}
                  name={f.field_name}
                  title={f.field_name}
                  onOpen={canEdit ? () => setDialog({ field: f }) : undefined}
                  detail={<p className="mt-0.5 truncate text-[13px] text-muted-foreground max-sm:line-clamp-2 max-sm:whitespace-normal" title={detail}>{detail}</p>}
                  // Too narrow for a second column on a phone: there the count follows the type.
                  phoneValue
                  value={t('fieldsTab.contacts', { count: f.filled })}
                  menuLabel={t('fieldsTab.moreFor', { name: f.field_name })}
                  menu={canEdit && (
                    <>
                      <DropdownMenuItem onClick={() => setDialog({ field: f })}>
                        <Pencil className="size-4" />
                        {t('fieldsTab.edit')}
                      </DropdownMenuItem>
                      <DropdownMenuSeparator className="bg-border" />
                      <DropdownMenuItem variant="destructive" onClick={() => setDeleting(f)}>
                        <Trash2 className="size-4" />
                        {t('fieldsTab.delete')}
                      </DropdownMenuItem>
                    </>
                  )}
                />
              );
            })}
          </ManageGroup>
          <p className="-mt-2 px-4 text-[13px] text-muted-foreground">{t('fieldsTab.hint')}</p>
        </>
      )}

      {dialog && (
        <FieldDialog
          field={dialog.field}
          onClose={() => setDialog(null)}
          onSaved={async () => {
            setDialog(null);
            await reload();
          }}
        />
      )}

      <AskWindow open={deleting !== null} onOpenChange={(open) => !open && setDeleting(null)} picture={<DeletePicture />}
        title={t('fieldsTab.deleteTitle', { name: deleting?.field_name ?? '' })} text={deleting ? deleteFieldWarning(deleting, t) : null}>
        <Button variant="destructive" disabled={busy} onClick={() => void remove()}>
          {busy && <Loader2 className="size-4 animate-spin" />}
          {t('fieldsTab.delete')}
        </Button>
        <Button variant="outline" onClick={() => setDeleting(null)} data-ask-cancel>{t('cancel')}</Button>
      </AskWindow>
    </div>
  );
}

type FieldsT = ReturnType<typeof useTranslations<'Contacts.redesign'>>;

/** Deletes a field through /api/custom-fields and toasts the outcome; true when it was deleted. */
export async function deleteField(field: CustomFieldSummary, t: FieldsT): Promise<boolean> {
  const res = await authFetch(`/api/custom-fields/${field.id}`, { method: 'DELETE' }).catch(() => null);
  const payload = (await res?.json().catch(() => null)) as { error?: string; segments?: string[] } | null;
  if (res?.status === 409 && payload?.segments) {
    toast.error(t('fieldsTab.segmentNeedsField', { names: payload.segments.join(', ') }));
    return false;
  }
  if (!res?.ok) {
    toast.error(t('fieldsTab.deleteFailed'));
    return false;
  }
  toast.success(t('fieldsTab.deleted', { name: field.field_name }));
  return true;
}

/** The delete warning: how many contacts lose a value and segments lose a condition. */
export function deleteFieldWarning(field: CustomFieldSummary, t: FieldsT): string {
  return [
    field.filled ? t('fieldsTab.deleteLosesValues', { count: field.filled }) : '',
    field.segments ? t('fieldsTab.deleteSegments', { count: field.segments }) : '',
    t('fieldsTab.cannotUndo'),
  ].filter(Boolean).join(' ');
}

const SERVER_ERRORS = ['name_required', 'name_too_long', 'name_taken', 'name_reserved', 'invalid_type', 'too_few', 'too_many', 'too_long'] as const;

export function FieldDialog({ field, onClose, onSaved }: { field: CustomFieldSummary | null; onClose: () => void; onSaved: () => Promise<void> }) {
  const t = useTranslations('Contacts.redesign');
  const [name, setName] = useState(field?.field_name ?? '');
  const [type, setType] = useState<CustomFieldType>(field?.field_type ?? 'text');
  const [choices, setChoices] = useState(field?.choices.join('\n') ?? '');
  const [errors, setErrors] = useState<{ name?: string; choices?: string }>({});
  const [saving, setSaving] = useState(false);
  /** Saved segments that filter on a removed choice: shown before the change is saved, which then needs a confirm. */
  const [affected, setAffected] = useState<{ choices: string; segments: string[] } | null>(null);
  const confirming = affected !== null && affected.choices === choices;

  async function save() {
    const list = parseChoices(choices);
    const problem = type === 'choice' ? checkChoices(list) : null;
    const next = {
      name: name.trim() ? undefined : t('fieldsTab.errors.name_required'),
      choices: problem ? t(`fieldsTab.errors.${problem}`) : undefined,
    };
    setErrors(next);
    if (next.name || next.choices) return;
    setSaving(true);
    const res = await authFetch(field ? `/api/custom-fields/${field.id}` : '/api/custom-fields', {
      method: field ? 'PATCH' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(field
        ? { name: name.trim(), ...(field.field_type === 'choice' ? { choices: list, ...(confirming ? { confirm: true } : {}) } : {}) }
        : { name: name.trim(), type, ...(type === 'choice' ? { choices: list } : {}) }),
    }).catch(() => null);
    const payload = (await res?.json().catch(() => null)) as { error?: string; segments?: string[] } | null;
    setSaving(false);
    if (res?.status === 409 && payload?.error === 'choice_in_segment' && payload.segments) {
      setAffected({ choices, segments: payload.segments });
      return;
    }
    if (res?.status === 409 && payload?.error === 'segment_needs_field' && payload.segments) {
      setErrors({ choices: t('fieldsTab.choiceSegmentNeedsField', { names: payload.segments.join(', ') }) });
      return;
    }
    if (!res?.ok) {
      const code = (SERVER_ERRORS as readonly string[]).includes(payload?.error ?? '') ? payload!.error! : null;
      if (code && ['too_few', 'too_many', 'too_long'].includes(code)) setErrors({ choices: t(`fieldsTab.errors.${code}`) });
      else if (code) setErrors({ name: t(`fieldsTab.errors.${code}`) });
      else toast.error(t('fieldsTab.saveFailed'));
      return;
    }
    toast.success(field ? t('fieldsTab.saved') : t('fieldsTab.created', { name: name.trim() }));
    await onSaved();
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent data-support-area="contacts.fields.editor" className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{field ? t('fieldsTab.editTitle') : t('fieldsTab.newTitle')}</DialogTitle>
          <DialogDescription>{t('fieldsTab.dialogDesc')}</DialogDescription>
        </DialogHeader>
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <div className="space-y-1.5">
            <Label htmlFor="field-name">{t('fieldsTab.name')}</Label>
            <Input id="field-name" value={name} maxLength={MAX_FIELD_NAME} placeholder={t('fieldsTab.namePlaceholder')}
              aria-invalid={!!errors.name} aria-describedby={errors.name ? 'field-name-error' : undefined}
              onChange={(e) => setName(e.target.value)} />
            {errors.name && <p id="field-name-error" className="text-xs font-medium text-destructive">{errors.name}</p>}
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="field-type">{t('fieldsTab.type')}</Label>
            <OptionSelect id="field-type" value={type} disabled={!!field} onValueChange={(v) => setType(v as CustomFieldType)} className="h-9"
              options={CUSTOM_FIELD_TYPES.map((value) => ({ value, label: t(`fieldsTab.types.${value}`) }))} />
            {field && <p className="text-xs text-muted-foreground">{t('fieldsTab.typeFixed')}</p>}
          </div>
          {type === 'choice' && (
            <div className="space-y-1.5">
              <Label htmlFor="field-choices">{t('fieldsTab.choices')}</Label>
              <Textarea id="field-choices" rows={4} value={choices} placeholder={t('fieldsTab.choicesPlaceholder')}
                aria-invalid={!!errors.choices} aria-describedby="field-choices-hint"
                onChange={(e) => setChoices(e.target.value)} />
              <p id="field-choices-hint" className={cn('text-xs', errors.choices ? 'font-medium text-destructive' : 'text-muted-foreground')}>
                {errors.choices ?? (field ? t('fieldsTab.choicesEditHint') : t('fieldsTab.choicesHint'))}
              </p>
              {confirming && affected && (
                <p role="alert" className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-foreground">
                  {t('fieldsTab.choiceInSegment', { names: affected.segments.join(', ') })}
                </p>
              )}
            </div>
          )}
          <DialogFooter className="flex-row justify-end">
            <Button type="button" variant="outline" onClick={onClose}>{t('cancel')}</Button>
            <Button type="submit" disabled={saving}>
              {saving && <Loader2 className="size-4 animate-spin" />}
              {confirming ? t('fieldsTab.saveAndUpdateSegments') : field ? t('fieldsTab.save') : t('fieldsTab.create')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
