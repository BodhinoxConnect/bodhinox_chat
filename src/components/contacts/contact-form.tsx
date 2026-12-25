'use client';

import { useState, useEffect } from 'react';
import { createClient } from '@/lib/data/client';
import { useAuth } from '@/hooks/use-auth';
import { addContactTag, deleteContactTag } from '@/lib/contacts/tag-api';
import { toast } from 'sonner';
import type { Contact, Tag, ContactTag } from '@/types';
import {
  findExistingContact,
  isExactMatch,
  isUniqueViolation,
  type ExistingContact,
} from '@/lib/contacts/dedupe';
import { parseInternationalPhone } from '@/lib/whatsapp/phone-utils';
import { MASK_CHAR } from '@/lib/inbox/masking';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { GroupedList, groupedControl } from '@/components/ui/grouped-list';
import { Loader2, AlertTriangle, Check, UserRound } from 'lucide-react';
import { avatarTone, initials } from '@/lib/ui/avatar-tone';
import { cn } from '@/lib/utils';
import { useTranslations } from 'next-intl';
import { saveContactField, useContactMembers } from './contacts-client';
import { OptionSelect } from '@/components/ui/option-select';

/** A grouped row: label column at the start, borderless value after it, hairline above all but the first. */
const hairline =
  'relative not-first:before:absolute not-first:before:top-0 not-first:before:end-0 not-first:before:start-4 not-first:before:h-px not-first:before:bg-separator';
const row = 'grid min-h-11 grid-cols-[5.75rem_minmax(0,1fr)] sm:grid-cols-[7.75rem_minmax(0,1fr)] items-center gap-2 py-1.5 ps-4 pe-2';
const rowLabel = 'block min-w-0 text-[15px] leading-tight font-normal break-words';
const rowField = cn(groupedControl, 'min-w-0');

interface ContactFormProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  contact?: Contact | null;
  contactTags?: ContactTag[];
  onSaved: () => void;
  /** Open an existing contact's detail view — used by the duplicate
   *  notice to jump to the contact that already owns this number. */
  onViewExisting?: (contactId: string) => void;
}

export function ContactForm({
  open,
  onOpenChange,
  contact,
  contactTags = [],
  onSaved,
  onViewExisting,
}: ContactFormProps) {
  const t = useTranslations('Contacts.form');
  const tx = useTranslations('Contacts.redesign');
  const db = createClient();
  const { accountId, user } = useAuth();
  const members = useContactMembers();
  const isEdit = !!contact;
  // The server sends a masked member only the masked number; it is shown
  // read-only, since the server refuses number writes from that member.
  const phoneMasked = !!contact?.phone?.includes(MASK_CHAR);

  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [company, setCompany] = useState('');
  const [city, setCity] = useState('');
  // '' is no one. A new contact starts owned by the member adding it (the owner is saved
  // through PATCH /api/contacts/[id], which checks the owner is a member).
  const [ownerId, setOwnerId] = useState('');
  const [saving, setSaving] = useState(false);

  // Duplicate-phone detection for NEW contacts. `exact` (same digits)
  // hard-blocks the save; a fuzzy trunk-variant match only warns. The
  // DB unique index (migration 022) is the real backstop — this is the
  // friendly heads-up before we get there.
  const [dupMatch, setDupMatch] = useState<
    { contact: ExistingContact; exact: boolean } | null
  >(null);
  const [checkingDup, setCheckingDup] = useState(false);

  const [tags, setTags] = useState<Tag[]>([]);
  const [selectedTagIds, setSelectedTagIds] = useState<string[]>([]);
  const [loadingTags, setLoadingTags] = useState(false);

  useEffect(() => {
    if (open) {
      setName(contact?.name ?? '');
      setPhone(contact?.phone ?? '');
      setEmail(contact?.email ?? '');
      setCompany(contact?.company ?? '');
      setCity(contact?.city ?? '');
      setOwnerId(contact ? (contact.owner_id ?? '') : (user?.id ?? ''));
      setSelectedTagIds(contactTags.map((ct) => ct.tag_id));
      setDupMatch(null);
      fetchTags();
    }
  }, [open, contact, user?.id]);

  // Look up an existing contact with this number (new contacts only).
  // Runs on blur so we don't query on every keystroke.
  async function checkDuplicate() {
    if (isEdit || !accountId) return;
    const value = phone.trim();
    if (!value) {
      setDupMatch(null);
      return;
    }
    setCheckingDup(true);
    try {
      const existing = await findExistingContact(db, accountId, value);
      setDupMatch(
        existing
          ? { contact: existing, exact: isExactMatch(existing, value) }
          : null,
      );
    } finally {
      setCheckingDup(false);
    }
  }

  async function fetchTags() {
    setLoadingTags(true);
    const { data } = await db
      .from('tags')
      .select('*')
      .order('name');
    if (data) setTags(data);
    setLoadingTags(false);
  }

  function toggleTag(tagId: string) {
    setSelectedTagIds((prev) =>
      prev.includes(tagId)
        ? prev.filter((id) => id !== tagId)
        : [...prev, tagId]
    );
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();

    if (!phone.trim()) {
      toast.error(t('phoneRequired'));
      return;
    }

    // A number typed here must carry its country code (leading `+`):
    // "4155551212" reads as a US number to the person typing it but is
    // delivered to +41 (Switzerland) by Meta (issue #586). Only checked
    // when the number actually changed — contacts created by the inbound
    // webhook store Meta's digits-only form, and editing their name must
    // not be blocked by a phone the user never touched.
    const phoneChanged = !isEdit || phone.trim() !== (contact?.phone ?? '');
    if (phoneChanged && !parseInternationalPhone(phone)) {
      toast.error(t('phoneNeedsCountryCode'));
      return;
    }

    // Hard-block an exact duplicate on create (the DB unique index is
    // the real backstop; this avoids a round-trip + a raw error toast).
    if (!isEdit && dupMatch?.exact) {
      toast.error(t('toastConflict'));
      return;
    }

    setSaving(true);

    try {
      const {
        data: { session },
      } = await db.auth.getSession();
      const user = session?.user;
      if (!user) throw new Error(t('notAuthenticated'));
      if (!accountId) throw new Error(t('notLinkedToAccount'));

      let contactId = contact?.id;

      if (isEdit && contactId) {
        const { error } = await db
          .from('contacts')
          .update({
            name: name.trim() || null,
            // Send the number only when it was changed: re-saving an
            // unchanged value could write back a masked display form.
            ...(phoneChanged && !phoneMasked ? { phone: phone.trim() } : {}),
            email: email.trim() || null,
            company: company.trim() || null,
            city: city.trim().slice(0, 200) || null,
            updated_at: new Date().toISOString(),
          })
          .eq('id', contactId);
        if (error) throw error;
      } else {
        const { data, error } = await db
          .from('contacts')
          .insert({
            user_id: user.id,
            account_id: accountId,
            name: name.trim() || null,
            phone: phone.trim(),
            email: email.trim() || null,
            company: company.trim() || null,
            city: city.trim().slice(0, 200) || null,
          })
          .select('id')
          .single();
        if (error) throw error;
        contactId = data.id;
      }

      // The owner goes through the profile route (a member check and a timeline row).
      if (contactId && ownerId !== (contact?.owner_id ?? '')) {
        const saved = await saveContactField(contactId, { field: 'owner_id', value: ownerId });
        if (!saved.ok) toast.error(tx('owner.saveFailed'));
      }

      // Sync tags
      if (contactId) {
        const existingTagIds = new Set(contactTags.map((tag) => tag.tag_id));
        const desiredTagIds = new Set(selectedTagIds);
        const toRemove = [...existingTagIds].filter((id) => !desiredTagIds.has(id));
        const toAdd = [...desiredTagIds].filter((id) => !existingTagIds.has(id));

        for (const tagId of toRemove) {
          await deleteContactTag(contactId, tagId);
        }
        for (const tagId of toAdd) {
          await addContactTag(contactId, tagId);
        }
      }

      toast.success(isEdit ? t('toastSuccessEdit') : t('toastSuccessAdd'));
      onOpenChange(false);
      onSaved();
    } catch (err: unknown) {
      // The unique index (migration 022) rejects a duplicate phone that
      // slipped past the on-blur check (race, or a format that
      // normalizes equal). Surface it as the friendly duplicate notice
      // and, for new contacts, point the user at the existing record.
      if (isUniqueViolation(err)) {
        toast.error(t('toastConflict'));
        if (!isEdit && accountId) {
          const existing = await findExistingContact(
            db,
            accountId,
            phone.trim(),
          );
          if (existing) setDupMatch({ contact: existing, exact: true });
        }
        return;
      }
      if ((err as { code?: string } | null)?.code === 'PHONE_MASKED') {
        toast.error(t('phoneMasked'));
        return;
      }
      const message = err instanceof Error ? err.message : t('toastError');
      toast.error(message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-support-area="contacts.contact-form" className="flex max-h-[calc(100dvh-2rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-md">
        <DialogHeader className="px-4 pt-4 pb-3">
          <DialogTitle>
            {isEdit ? t('editTitle') : t('addTitle')}
          </DialogTitle>
          <DialogDescription>
            {isEdit
              ? t('editDesc')
              : t('addDesc')}
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="flex min-h-0 flex-1 flex-col">
          <div className="slim-scroll min-h-0 flex-1 space-y-5 overflow-x-hidden overflow-y-auto border-y border-separator bg-muted/40 px-4 py-4">
            <div
              aria-hidden
              className={cn(
                'mx-auto flex size-16 items-center justify-center rounded-full text-xl font-medium',
                name.trim() ? avatarTone(name) : 'bg-muted text-muted-foreground',
              )}
            >
              {name.trim() ? initials(name) : <UserRound className="size-7" />}
            </div>

            <GroupedList>
              <div className={cn(hairline, row)}>
                <Label htmlFor="cf-name" className={rowLabel}>
                  {t('nameLabel')}
                </Label>
                <Input
                  id="cf-name"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder={t('namePlaceholder')}
                  className={rowField}
                />
              </div>
              <div className={hairline}>
                <div className={row}>
                  <Label htmlFor="cf-phone" className={rowLabel}>
                    <span>
                      {t('phoneLabel')}&nbsp;<span className="text-destructive">*</span>
                    </span>
                  </Label>
                  <Input
                    id="cf-phone"
                    value={phone}
                    readOnly={phoneMasked}
                    aria-readonly={phoneMasked}
                    onChange={(e) => {
                      setPhone(e.target.value);
                      if (dupMatch) setDupMatch(null);
                    }}
                    onBlur={checkDuplicate}
                    placeholder={t('phonePlaceholder')}
                    className={rowField}
                  />
                </div>
                {dupMatch ? (
                  <div
                    className={`mx-4 mb-3 flex items-start gap-2 rounded-xl border px-3 py-2 text-xs ${
                      dupMatch.exact
                        ? 'border-destructive/30 bg-destructive/10 text-destructive'
                        : 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300'
                    }`}
                  >
                    <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                    <div className="space-y-1">
                      <p>
                        {dupMatch.exact
                          ? t('dupExact')
                          : t('dupSimilar')}
                      </p>
                      {onViewExisting && (
                        <button
                          type="button"
                          onClick={() => onViewExisting(dupMatch.contact.id)}
                          className="font-medium underline underline-offset-2 hover:no-underline"
                        >
                          {t('viewExisting', { name: dupMatch.contact.name || dupMatch.contact.phone })}
                        </button>
                      )}
                    </div>
                  </div>
                ) : (
                  <p className="px-4 pb-2.5 text-xs text-muted-foreground">
                    {phoneMasked ? t('phoneMaskedHint') : t('phoneHint')}
                  </p>
                )}
              </div>
              <div className={cn(hairline, row)}>
                <Label htmlFor="cf-email" className={rowLabel}>
                  {t('emailLabel')}
                </Label>
                <Input
                  id="cf-email"
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder={t('emailPlaceholder')}
                  className={rowField}
                />
              </div>
            </GroupedList>

            <GroupedList>
              <div className={cn(hairline, row)}>
                <Label htmlFor="cf-company" className={rowLabel}>
                  {t('companyLabel')}
                </Label>
                <Input
                  id="cf-company"
                  value={company}
                  onChange={(e) => setCompany(e.target.value)}
                  placeholder={t('companyPlaceholder')}
                  className={rowField}
                />
              </div>
              <div className={cn(hairline, row)}>
                <Label htmlFor="cf-city" className={rowLabel}>
                  {tx('fields.city')}
                </Label>
                <Input
                  id="cf-city"
                  value={city}
                  maxLength={200}
                  onChange={(e) => setCity(e.target.value)}
                  className={rowField}
                />
              </div>
              <div className={cn(hairline, row)}>
                <Label htmlFor="cf-owner" className={rowLabel}>
                  {tx('fields.owner')}
                </Label>
                <OptionSelect
                  id="cf-owner"
                  value={ownerId}
                  onValueChange={setOwnerId}
                  className={cn(rowField, 'h-9')}
                  options={[
                    { value: '', label: tx('owner.noOne') },
                    ...members.map((m) => ({ value: m.user_id, label: m.full_name || tx('owner.unnamedMember') })),
                    ...(ownerId && !members.some((m) => m.user_id === ownerId) && members.length > 0 ? [{ value: ownerId, label: tx('owner.formerMember') }] : []),
                  ]}
                />
              </div>
            </GroupedList>

            <GroupedList header={t('tagsLabel')}>
              <div className="px-4 py-3">
                {loadingTags ? (
                  <div className="flex items-center gap-2 text-muted-foreground text-sm">
                    <Loader2 className="size-3 animate-spin" />
                    {t('loadingTags')}
                  </div>
                ) : tags.length === 0 ? (
                  <p className="text-xs text-muted-foreground">
                    {t('noTagsAvailable')}
                  </p>
                ) : (
                  <div className="flex flex-wrap gap-2">
                    {tags.map((tag) => {
                      const selected = selectedTagIds.includes(tag.id);
                      return (
                        <button
                          key={tag.id}
                          type="button"
                          aria-pressed={selected}
                          onClick={() => toggleTag(tag.id)}
                          className={cn(
                            'inline-flex min-h-7 max-w-full cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium transition-colors outline-none focus-visible:ring-3 focus-visible:ring-ring/50',
                            !selected && 'border-border text-foreground hover:bg-muted',
                          )}
                          style={
                            selected
                              ? { backgroundColor: tag.color + '20', color: `color-mix(in srgb, ${tag.color} 55%, var(--foreground))`, borderColor: tag.color }
                              : undefined
                          }
                        >
                          {selected ? (
                            <Check aria-hidden className="size-3 shrink-0" />
                          ) : (
                            <span aria-hidden className="size-2 shrink-0 rounded-full" style={{ backgroundColor: tag.color }} />
                          )}
                          <span className="min-w-0 truncate">{tag.name}</span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            </GroupedList>
          </div>

          <DialogFooter className="m-0 flex-row justify-end border-t-0 bg-transparent">
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
              className="border-border text-muted-foreground hover:bg-muted"
            >
              {t('cancel')}
            </Button>
            <Button
              type="submit"
              disabled={saving || checkingDup || (!isEdit && !!dupMatch?.exact)}
            >
              {saving && <Loader2 className="size-4 animate-spin" />}
              {isEdit ? t('update') : t('create')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
