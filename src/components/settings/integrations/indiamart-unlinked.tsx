'use client';

// Enquiries that belong to no contact (ie-g), on the IndiaMART card. Erasing a contact empties its enquiries; these have none, so an admin
// deletes them here one by one. The server keeps only the enquiry's id, so it is not imported again.
import { useEffect, useState } from 'react';
import { Loader2, Trash2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { authFetch } from '@/lib/auth/client';
import type { IndiamartUnlinkedLeadDto, IndiamartUnlinkedLeads } from '@/lib/integrations/indiamart/connection';
import { SettingsBlock } from '../settings-row';

const URL = '/api/integrations/indiamart/leads';

/** One page, or null when there was no answer. */
export async function loadUnlinkedEnquiries(before: string | null): Promise<IndiamartUnlinkedLeads | null> {
  const res = await authFetch(before ? `${URL}?before=${before}` : URL, { cache: 'no-store' }).catch(() => null);
  return res?.ok ? ((await res.json().catch(() => null)) as IndiamartUnlinkedLeads | null) : null;
}
/** True once it is gone; an enquiry already deleted (404) is gone too. */
export async function deleteEnquiry(id: string): Promise<boolean> {
  const res = await authFetch(`${URL}/${id}`, { method: 'DELETE' }).catch(() => null);
  return res !== null && (res.ok || res.status === 404);
}

export function UnlinkedEnquiries({ when }: { when: (iso: string) => string }) {
  const t = useTranslations('Indiamart.card');
  const te = useTranslations('Indiamart.errors');
  const confirm = useConfirm();
  const [page, setPage] = useState<IndiamartUnlinkedLeads>({ leads: [], next: null });
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    void loadUnlinkedEnquiries(null).then((first) => { if (live && first) setPage(first); });
    return () => { live = false; };
  }, []);

  const older = async () => {
    setBusy(true);
    const more = await loadUnlinkedEnquiries(page.next);
    setBusy(false);
    if (more) setPage((prev) => ({ leads: [...prev.leads, ...more.leads], next: more.next }));
    else toast.error(te('generic'));
  };
  const remove = async (id: string) => {
    if (!(await confirm({ title: t('deleteEnquiryTitle'), body: t('deleteEnquiryText'), confirmLabel: t('deleteEnquiry'), destructive: true }))) return;
    setBusy(true);
    const gone = await deleteEnquiry(id);
    setBusy(false);
    if (!gone) return void toast.error(te('generic'));
    setPage((prev) => ({ ...prev, leads: prev.leads.filter((lead) => lead.id !== id) }));
    toast.success(t('enquiryDeleted'));
  };
  return <UnlinkedEnquiriesView page={page} busy={busy} when={when} onDelete={(id) => void remove(id)} onOlder={() => void older()} />;
}

export function UnlinkedEnquiriesView({ page, busy, when, onDelete, onOlder }: {
  page: IndiamartUnlinkedLeads; busy: boolean; when: (iso: string) => string; onDelete: (id: string) => void; onOlder: () => void;
}) {
  const t = useTranslations('Indiamart.card');
  if (!page.leads.length && !page.next) return null;
  const who = (lead: IndiamartUnlinkedLeadDto) => lead.senderName ?? lead.senderEmail ?? lead.senderPhone ?? t('unknown');
  return (
    <SettingsBlock className="space-y-2">
      <div>
        <p className="text-sm font-medium text-foreground">{t('unlinked')}</p>
        <p className="text-xs text-muted-foreground">{t('unlinkedHint')}</p>
      </div>
      <ul className="divide-y divide-border/60">
        {page.leads.map((lead) => (
          <li key={lead.id} className="flex items-center justify-between gap-3 py-1.5 text-xs">
            <div className="min-w-0 break-words">
              <p className="font-medium text-foreground">{who(lead)}</p>
              <p className="text-muted-foreground">
                {[lead.senderCompany, lead.senderEmail, lead.senderPhone, lead.productName, when(lead.receivedAt)].filter(Boolean).join(' · ')}
              </p>
            </div>
            <Button type="button" variant="outline" size="sm" className="min-h-11 shrink-0 sm:min-h-8" disabled={busy}
              aria-label={t('deleteEnquiryOf', { buyer: who(lead) })} onClick={() => onDelete(lead.id)}>
              <Trash2 className="size-3.5" aria-hidden="true" /> {t('deleteEnquiry')}
            </Button>
          </li>
        ))}
      </ul>
      {page.next && (
        <Button type="button" variant="outline" size="sm" className="min-h-11 sm:min-h-8" disabled={busy} onClick={onOlder}>
          {busy && <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />} {t('olderEnquiries')}
        </Button>
      )}
    </SettingsBlock>
  );
}
