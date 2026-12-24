'use client';

/**
 * Staff booking: pick a customer (existing contact), a service, a location
 * that offers it, optionally a practitioner, then a free time. The server
 * re-checks the slot under its locks and confirms at once; the customer's
 * confirmation and reminders are queued with the booking.
 */
import { OptionSelect } from '@/components/ui/option-select';
import { useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';
import { useLocale, useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { ContactPicker, type PickedContact } from '@/components/ui/contact-picker';
import { Dialog, DialogClose, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { GroupedList, GroupedListField, groupedControl } from '@/components/ui/grouped-list';
import { cn } from '@/lib/utils';
import type { Slot } from '@/lib/appointments/types';
import { SlotSelector } from './slot-selector';
import { apiRequest, useFailureText, type AppointmentConfig } from './shared';

/** A menu at the end of a grouped row: no box of its own. */
const rowSelect = cn(groupedControl, 'min-h-9 w-auto min-w-0 gap-1.5 text-end leading-5 whitespace-normal *:data-[slot=select-value]:block *:data-[slot=select-value]:text-end *:data-[slot=select-value]:line-clamp-none data-[size=default]:h-auto pointer-coarse:min-h-11 pointer-coarse:data-[size=default]:h-auto pe-1 text-[15px] text-muted-foreground');

/** Locations offering a service, and whether it is pooled there (pure; tested). */
export function offeringChoices(config: Pick<AppointmentConfig, 'offerings' | 'locations' | 'staff'>, serviceId: string) {
  const rows = config.offerings.filter((o) => o.service_id === serviceId);
  const locationIds = new Set(rows.map((o) => o.location_id));
  const locations = config.locations.filter((l) => locationIds.has(l.id) && !l.archived_at);
  const staffAt = (locationId: string) => {
    const ids = new Set(rows.filter((o) => o.location_id === locationId && o.staff_id).map((o) => o.staff_id as string));
    return config.staff.filter((s) => ids.has(s.id) && !s.archived_at);
  };
  return { locations, staffAt };
}

export function NewAppointmentDialog({
  open, onOpenChange, config, onBooked, preferred, initialContact,
}: {
  open: boolean; onOpenChange: (open: boolean) => void; config: AppointmentConfig; onBooked: (id: string) => void;
  /** A day and time clicked on the week calendar: offered first once a service and location are chosen. */
  preferred?: { date: string; time: string } | null;
  /** The customer to book for (a contact card or chat opened the dialog); still changeable. */
  initialContact?: { id: string; name: string | null } | null;
}) {
  const t = useTranslations('Appointments');
  const ts = useTranslations('Sales.appointments');
  const locale = useLocale();
  const failureText = useFailureText();
  const [contact, setContact] = useState<PickedContact | null>(null);
  const contactId = contact?.id ?? '';
  const services = useMemo(() => config.services.filter((s) => !s.archived_at), [config.services]);
  const [serviceId, setServiceId] = useState('');
  const [locationId, setLocationId] = useState('');
  const [staffId, setStaffId] = useState('');
  const [slot, setSlot] = useState<Slot | null>(null);
  const [busy, setBusy] = useState(false);

  // Each opening starts from the given customer (or none).
  const initialId = initialContact?.id ?? null;
  const initialName = initialContact?.name ?? null;
  useEffect(() => {
    if (!open) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the prefill follows the prop on each opening
    setContact(initialId ? { id: initialId, name: initialName, phone: null } : null);
  }, [open, initialId, initialName]);

  const choices = useMemo(() => offeringChoices(config, serviceId), [config, serviceId]);
  const staffHere = locationId ? choices.staffAt(locationId) : [];

  const reset = () => {
    setContact(null);
    setServiceId('');
    setLocationId('');
    setStaffId('');
    setSlot(null);
  };

  async function book() {
    if (!slot || !contactId || !serviceId || !locationId) return;
    setBusy(true);
    const r = await apiRequest<{ appointment: { id: string } }>('/api/appointments', {
      method: 'POST',
      // "Any practitioner": the server picks a free one from the slot's list under its locks.
      body: { contact_id: contactId, service_id: serviceId, location_id: locationId, staff_id: staffId || null, start_at: slot.startAt },
    });
    setBusy(false);
    if (!r.ok) {
      toast.error(failureText(r));
      if (r.code === 'slot_unavailable') setSlot(null);
      return;
    }
    toast.success(t('create.booked'));
    reset();
    onOpenChange(false);
    onBooked(r.data.appointment.id);
  }

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!v) reset(); onOpenChange(v); }}>
      {/* With the contact already chosen, start at the service: focusing the contact opens its search. */}
      <DialogContent initialFocus={() => (contact ? document.getElementById('appt-service') : null) ?? true} className="flex max-h-[90vh] flex-col gap-0 p-0 sm:max-w-xl">
        <DialogHeader className="px-4 pt-4 pb-3 pe-12"><DialogTitle className="text-[17px] font-semibold">{t('create.title')}</DialogTitle></DialogHeader>
        {/* The minimum height leaves room for the customer search results, which open over the rows. */}
        <div className="slim-scroll min-h-[min(24rem,55vh)] flex-1 space-y-6 overflow-y-auto border-y border-separator bg-muted/40 px-4 py-5">
          <GroupedList className="*:data-[slot=grouped-list-group]:overflow-visible">
            <GroupedListField stacked htmlFor="appt-contact" label={t('create.contact')}>
              <div className="-mx-2 [&_input]:border-transparent! [&_input]:bg-transparent!">
                <ContactPicker id="appt-contact" value={contact} onChange={setContact} placeholder={t('create.contactSearch')} disabled={busy} />
              </div>
            </GroupedListField>
          </GroupedList>
          <GroupedList footer={preferred ? ts('requestedTime', {
            when: new Intl.DateTimeFormat(locale, { weekday: 'long', day: 'numeric', month: 'long', hour: 'numeric', minute: '2-digit', timeZone: 'UTC' })
              .format(new Date(`${preferred.date}T${preferred.time}:00Z`)),
          }) : services.length === 0 ? t('create.noServices') : undefined}>
            <GroupedListField htmlFor="appt-service" label={t('create.service')}>
              <OptionSelect id="appt-service" value={serviceId} disabled={services.length === 0} className={rowSelect}
                onValueChange={(v) => { setServiceId(v); setLocationId(''); setStaffId(''); setSlot(null); }}
                options={[{ value: '', label: t('create.choose') }, ...services.map((s) => ({ value: s.id, label: s.name }))]} />
            </GroupedListField>
            <GroupedListField htmlFor="appt-location" label={t('create.location')}>
              <OptionSelect id="appt-location" value={locationId} disabled={!serviceId} className={rowSelect}
                onValueChange={(v) => { setLocationId(v); setStaffId(''); setSlot(null); }}
                options={[{ value: '', label: t('create.choose') }, ...choices.locations.map((l) => ({ value: l.id, label: l.name }))]} />
            </GroupedListField>
            <GroupedListField htmlFor="appt-staff" label={t('create.practitioner')}>
              <OptionSelect id="appt-staff" value={staffId} disabled={!locationId || staffHere.length === 0} className={rowSelect}
                onValueChange={(v) => { setStaffId(v); setSlot(null); }}
                options={[{ value: '', label: staffHere.length ? t('schedule.anyStaff') : t('schedule.pool') }, ...staffHere.map((s) => ({ value: s.id, label: s.display_name }))]} />
            </GroupedListField>
          </GroupedList>
          {serviceId && locationId && (
            <GroupedList>
              <div className="min-w-0 px-4 py-3">
                <SlotSelector key={`${serviceId}|${locationId}|${staffId}`} query={{ serviceId, locationId, staffId }} value={slot} onChange={setSlot}
                  disabled={busy} preferred={preferred} />
              </div>
            </GroupedList>
          )}
        </div>
        <DialogFooter className="mx-0 mb-0 flex-row justify-end border-t-0">
          <DialogClose render={<Button type="button" variant="outline" disabled={busy} />}>{t('create.cancel')}</DialogClose>
          <Button type="button" disabled={busy || !slot || !contactId} onClick={() => void book()}>{t('create.title')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
