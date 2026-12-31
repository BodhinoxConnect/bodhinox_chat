'use client';

// The contact page's "Delivery addresses" (A07, 175): the addresses the customer has in the shop, up to five. Agents of the area Shop add,
// change and delete them; with masked phone numbers they are only read. Shown while CONTACT_ADDRESSES_ENABLED is on (contact_addresses in
// GET /api/contacts/[id]). Every change answers the fresh list.
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { Loader2, MapPin, Pencil, Trash2 } from 'lucide-react';

import { ROW_HAIRLINE } from '@/components/ai/kit/page-kit';
import { addressText, contactAddresses, type AddressFields, type ContactAddresses as Addresses, type SavedAddress } from '@/components/commerce/addresses-client';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { MAX_SAVED_ADDRESSES } from '@/lib/commerce/shop-customer-cookie';
import { cn } from '@/lib/utils';
import { AskWindow, EmptyLine, ProfileSection } from './profile-section';

const FIELDS = ['name', 'phone', 'line1', 'line2', 'city', 'state', 'postal_code', 'country', 'instructions'] as const;
type Field = (typeof FIELDS)[number];
type Form = Record<Field, string>;
const MAX: Record<Field, number> = { name: 100, phone: 20, line1: 200, line2: 200, city: 100, state: 100, postal_code: 12, country: 2, instructions: 300 };
const OPTIONAL = new Set<Field>(['line2', 'state', 'instructions']);
const WIDE = new Set<Field>(['line1', 'line2', 'instructions']);

export function ContactAddresses({ contactId, name, phone }: { contactId: string; /** Filled into a new address. */ name?: string | null; phone?: string | null }) {
  const t = useTranslations('Contacts.addresses');
  const tc = useTranslations('Contacts.redesign');
  const locale = useLocale();
  const [data, setData] = useState<Addresses | null>(null);
  const [failed, setFailed] = useState(false);
  const [editing, setEditing] = useState<SavedAddress | 'new' | null>(null);
  const [removing, setRemoving] = useState<SavedAddress | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const answer = await contactAddresses(contactId);
    setFailed(!answer.ok);
    if (answer.ok) setData(answer.data);
  }, [contactId]);
  useEffect(() => {
    // State is set after the response arrives.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);

  /** A refusal that is about the list, not the form: somebody else, or the customer, changed it. */
  const refused = (code: string, otherwise: string) => {
    toast.error(code === 'not_found' ? t('gone') : code === 'address_limit' ? t('limit', { max: MAX_SAVED_ADDRESSES }) : otherwise);
    if (code === 'not_found' || code === 'address_limit') void load();
  };

  async function remove() {
    if (!removing) return;
    setBusy(true);
    const answer = await contactAddresses(contactId, 'DELETE', removing.id);
    setBusy(false);
    setRemoving(null);
    if (!answer.ok) return refused(answer.code, t('deleteFailed'));
    setData(answer.data);
    toast.success(t('deleted'));
  }

  const full = !!data && data.addresses.length >= MAX_SAVED_ADDRESSES;
  return (
    <ProfileSection id="ct-addresses" title={t('title')} area="contacts.profile.addresses"
      hint={!data ? null : !data.can_change ? t('masked') : full ? t('limit', { max: MAX_SAVED_ADDRESSES }) : t('hint')}
      action={data?.can_change && !full ? (
        <Button variant="link" size="sm" className="h-auto min-h-6 shrink-0 p-0 text-[13px]" onClick={() => setEditing('new')}>{t('add')}</Button>
      ) : null}>
      {data?.addresses.map((a) => {
        const address = addressText(a, locale);
        return (
          <div key={a.id} data-address-row className={cn(ROW_HAIRLINE, 'flex items-start gap-3 px-4 py-2.5')}>
            <MapPin aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
            <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
              <p className="text-[15px] leading-snug text-foreground">{a.name}</p>
              <p className="text-[13px] leading-snug text-muted-foreground"><bdi>{address}</bdi></p>
              <p className="text-[13px] leading-snug text-muted-foreground"><bdi dir="ltr">{a.phone}</bdi></p>
              {a.instructions ? <p className="text-[13px] leading-snug text-muted-foreground"><bdi>{a.instructions}</bdi></p> : null}
            </div>
            {data.can_change && (
              <div className="-me-2 flex shrink-0">
                <Button variant="ghost" size="icon-sm" className="text-muted-foreground" aria-label={t('editOne', { address })} onClick={() => setEditing(a)}><Pencil className="size-3.5" /></Button>
                <Button variant="ghost" size="icon-sm" className="text-muted-foreground hover:text-destructive" aria-label={t('deleteOne', { address })} onClick={() => setRemoving(a)}><Trash2 className="size-3.5" /></Button>
              </div>
            )}
          </div>
        );
      })}
      {data?.addresses.length === 0 && <EmptyLine>{t('none')}</EmptyLine>}
      {!data && (failed ? (
        <div role="alert" className="px-4 py-3 text-[13px] text-muted-foreground">
          {t('loadFailed')}{' '}
          <Button variant="link" size="sm" className="h-auto p-0" onClick={() => void load()}>{tc('profile.retry')}</Button>
        </div>
      ) : <div aria-hidden className="px-4 py-3"><div className="h-10 animate-pulse rounded-lg bg-muted" /></div>)}

      {editing && (
        <AddressWindow key={editing === 'new' ? 'new' : editing.id} address={editing === 'new' ? null : editing} name={name} phone={phone} onClose={() => setEditing(null)}
          save={async (fields) => {
            const answer = await contactAddresses(contactId, editing === 'new' ? 'POST' : 'PUT', editing === 'new' ? undefined : editing.id, fields);
            if (answer.ok) {
              setData(answer.data);
              setEditing(null);
              toast.success(t('saved'));
              return null;
            }
            if (answer.code === 'invalid' && (FIELDS as readonly string[]).includes(answer.field ?? '')) return answer.field!;
            if (answer.code === 'not_found' || answer.code === 'address_limit') setEditing(null);
            refused(answer.code, t('saveFailed'));
            return null;
          }} />
      )}
      <AskWindow open={removing !== null} onOpenChange={(open) => { if (!open) setRemoving(null); }}
        picture={<span className="flex size-12 items-center justify-center rounded-full bg-destructive/10 text-destructive"><Trash2 className="size-5" /></span>}
        title={t('deleteTitle')} text={t('deleteText')} note={removing ? <bdi>{addressText(removing, locale)}</bdi> : undefined}>
        <Button variant="destructive" disabled={busy} onClick={() => void remove()}>{busy && <Loader2 className="size-4 animate-spin" />}{t('delete')}</Button>
        <Button variant="outline" onClick={() => setRemoving(null)} data-ask-cancel>{tc('cancel')}</Button>
      </AskWindow>
    </ProfileSection>
  );
}

/** The form. `save` answers the field the server refused, or null; it closes the window itself. */
function AddressWindow({ address, name, phone, onClose, save }: {
  address: SavedAddress | null;
  name?: string | null;
  phone?: string | null;
  onClose: () => void;
  save: (fields: AddressFields) => Promise<string | null>;
}) {
  const t = useTranslations('Contacts.addresses');
  const tc = useTranslations('Contacts.redesign');
  const [form, setForm] = useState<Form>(() => ({
    name: address?.name ?? name?.slice(0, 100) ?? '', phone: address?.phone ?? phone ?? '', line1: address?.line1 ?? '', line2: address?.line2 ?? '', city: address?.city ?? '',
    state: address?.state ?? '', postal_code: address?.postal_code ?? '', country: address?.country ?? 'IN', instructions: address?.instructions ?? '',
  }));
  const [wrong, setWrong] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    // A form inside a page that can have one of its own.
    event.stopPropagation();
    if (busy) return;
    const value = (field: Field) => form[field].trim();
    const show = (field: string | null) => {
      setWrong(field);
      if (field) document.getElementById(`ct-address-${field}`)?.focus();
    };
    // Only spaces pass the browser's own check of a required field.
    const blank = FIELDS.find((field) => !OPTIONAL.has(field) && !value(field));
    if (blank) return show(blank);
    setBusy(true);
    const field = await save({
      name: value('name'), phone: value('phone'), line1: value('line1'), line2: value('line2') || null, city: value('city'), state: value('state') || null,
      postal_code: value('postal_code'), country: value('country'), instructions: value('instructions') || null,
      // Not a field here, as in the shop: kept while the state it belongs to stays.
      state_code: address && value('state') === (address.state ?? '') && value('country') === address.country ? address.state_code : null,
    });
    setBusy(false);
    show(field);
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <DialogContent className="flex max-h-[calc(100dvh-2rem)] flex-col gap-4 sm:max-w-lg" data-support-area="contacts.profile.addresses">
        <DialogHeader>
          <DialogTitle>{address ? t('edit') : t('add')}</DialogTitle>
          <DialogDescription>{t('hint')}</DialogDescription>
        </DialogHeader>
        <form className="flex min-h-0 flex-1 flex-col gap-4" onSubmit={(e) => void submit(e)}>
          <div className="slim-scroll -mx-1 grid min-h-0 flex-1 gap-3 overflow-y-auto px-1 pb-1 sm:grid-cols-2">
            {FIELDS.map((field) => {
              const id = `ct-address-${field}`;
              const note = wrong === field ? t('checkField') : field === 'country' ? t('countryHint') : null;
              const props = {
                id, value: form[field], maxLength: MAX[field], required: !OPTIONAL.has(field), autoComplete: 'off',
                'aria-invalid': wrong === field || undefined, 'aria-describedby': note ? `${id}-note` : undefined,
              };
              const set = (value: string) => { setForm((f) => ({ ...f, [field]: field === 'country' ? value.toUpperCase() : value })); if (wrong === field) setWrong(null); };
              return (
                <div key={field} className={cn('min-w-0 space-y-1.5', WIDE.has(field) && 'sm:col-span-2')}>
                  <Label htmlFor={id}>{t(`fields.${field}`)}</Label>
                  {field === 'instructions' ? <Textarea {...props} rows={2} onChange={(e) => set(e.target.value)} />
                    : <Input {...props} type={field === 'phone' ? 'tel' : 'text'} dir={field === 'phone' ? 'ltr' : undefined} className={field === 'phone' ? 'rtl:text-end' : undefined}
                      onChange={(e) => set(e.target.value)} />}
                  {note && <p id={`${id}-note`} role={wrong === field ? 'alert' : undefined} className={cn('text-xs', wrong === field ? 'font-medium text-destructive' : 'text-muted-foreground')}>{note}</p>}
                </div>
              );
            })}
          </div>
          <DialogFooter className="flex-row justify-end">
            <Button type="button" variant="outline" disabled={busy} onClick={onClose}>{tc('cancel')}</Button>
            <Button type="submit" disabled={busy}>{busy && <Loader2 className="size-4 animate-spin" />}{t('save')}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
