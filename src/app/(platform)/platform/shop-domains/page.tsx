'use client';

// Console: shops' own web addresses (v1.4-f) and those of tracked links (backlog 87). A seller proved the address (TXT record); staff add it in the hosting console, type the
// records it gave here, wait for the certificate and activate it. Release frees an address whose owner changed. One whose TXT record is gone
// is stopped by the daily check; its seller can prove it again, and one of tracked links comes back by itself. A removed or released one is listed until it is deleted at the hosting side.

import { useState } from 'react';
import Link from 'next/link';
import { Globe } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import type { PlatformShopDomainAction, PlatformShopDomainRow } from '@/types/platform';
import { platformApi, useErrorText, usePlatformData } from '../../_components/platform-api';
import { PlatformPermissionGate } from '../../_components/platform-role';
import {
  ConsoleDate, ConsoleEmpty, ConsoleError, ConsolePageHeader, ConsoleSection, NoticeMessage, StatusPill, TableSkeleton, type Notice, type Tone,
} from '../../_components/console-ui';

const TONE: Record<PlatformShopDomainRow['status'], Tone> = { removing: 'red', stopped: 'red', verified: 'amber', active: 'green' };
const ERRORS = ['invalid', 'reason_required', 'invalid_shop_domain_records', 'unknown_shop_domain', 'shop_domain_state', 'rate_limited'] as const;

function Field({ id, label, value, onChange, maxLength, hint }: { id: string; label: string; value: string; onChange: (v: string) => void; maxLength: number; hint?: string }) {
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input id={id} value={value} maxLength={maxLength} autoComplete="off" spellCheck={false} onChange={(e) => onChange(e.target.value)} />
      {hint && <p className="text-footnote text-muted-foreground">{hint}</p>}
    </div>
  );
}

function DomainCard({ row, onChanged }: { row: PlatformShopDomainRow; onChanged: () => void }) {
  const t = useTranslations('Platform.shopDomains');
  const errorText = useErrorText();
  const [cname, setCname] = useState(row.cnameTarget ?? '');
  const [txtName, setTxtName] = useState(row.txtName ?? '');
  const [txtValue, setTxtValue] = useState(row.txtValue ?? '');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);

  async function act(action: PlatformShopDomainAction, body: Record<string, unknown> = {}) {
    setBusy(true);
    setNotice(null);
    try {
      await platformApi(`/api/platform/shop-domains/${row.id}`, { body: { action, ...body } });
      if (action === 'records') setNotice({ text: t('saved') });
      onChanged();
    } catch (error) {
      setNotice({ text: errorText(error, ERRORS, (code) => t(`errors.${code}`)), error: true });
    } finally {
      setBusy(false);
    }
  }

  return (
    <ConsoleSection title={row.hostname} testId="shop-domain" action={<StatusPill tone={TONE[row.status]}>{t(`status.${row.status}`)}</StatusPill>}>
      <div className="flex flex-col gap-4">
        <p className="text-callout text-muted-foreground">
          <Link href={`/platform/tenants/${row.accountId}`} className="text-foreground font-medium hover:underline">{row.accountName}</Link>
          {row.purpose === 'links' ? <> · {t('forLinks')}</> : row.handle && <> · /s/{row.handle}</>} · {t(row.status === 'active' ? 'since' : 'proven')} <ConsoleDate value={row.status === 'active' ? row.activatedAt : row.verifiedAt} time />
        </p>
        {row.status !== 'removing' && row.checkError && (
          <p className="text-callout">
            {t(`record.${row.checkError}`)} {t('lastChecked')} <ConsoleDate value={row.lastCheckedAt} time />
          </p>
        )}
        {row.status === 'stopped' && <p className="text-callout">{t(row.purpose === 'links' ? 'stoppedHelpLinks' : 'stoppedHelp')}</p>}
        {row.status === 'removing' ? (
          <>
            <p className="text-callout">{t(row.liveElsewhere ? 'liveElsewhere' : 'removeHelp')}</p>
            <div><Button type="button" size="sm" disabled={busy} onClick={() => void act('purge')}>{t('purge')}</Button></div>
          </>
        ) : (
          <>
            {row.status !== 'stopped' && <form className="flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); void act('records', { cnameTarget: cname, txtName: txtName || null, txtValue: txtValue || null }); }}>
              <div className="grid gap-3 md:grid-cols-3">
                <Field id={`cname-${row.id}`} label={t('cname')} value={cname} onChange={setCname} maxLength={253} />
                <Field id={`txt-name-${row.id}`} label={t('txtName')} value={txtName} onChange={setTxtName} maxLength={253} />
                <Field id={`txt-value-${row.id}`} label={t('txtValue')} value={txtValue} onChange={setTxtValue} maxLength={500} />
              </div>
              <div className="flex flex-wrap gap-2">
                <Button type="submit" size="sm" variant="outline" disabled={busy || !cname.trim()}>{t('saveRecords')}</Button>
                {row.status === 'verified' && <Button type="button" size="sm" disabled={busy || !row.cnameTarget} onClick={() => void act('activate')}>{t('activate')}</Button>}
              </div>
              {row.status === 'verified' && <p className="text-footnote text-muted-foreground">{t('activateHelp')}</p>}
            </form>}
            <div className="flex flex-col gap-3">
              <Field id={`reason-${row.id}`} label={t('reason')} value={reason} onChange={setReason} maxLength={500} hint={t('releaseHelp')} />
              <div className="flex flex-wrap gap-2">
                {row.status === 'active' && <Button type="button" size="sm" variant="outline" disabled={busy || reason.trim().length < 10}
                  onClick={() => void act('deactivate', { reason: reason.trim() })}>{t('deactivate')}</Button>}
                <Button type="button" size="sm" variant="destructive" disabled={busy || reason.trim().length < 10}
                  onClick={() => void act('release', { reason: reason.trim() })}>{t('release')}</Button>
              </div>
            </div>
          </>
        )}
        <NoticeMessage notice={notice} />
      </div>
    </ConsoleSection>
  );
}

function ShopDomainsContent() {
  const t = useTranslations('Platform.shopDomains');
  const { data, error, retry, setData } = usePlatformData<{ domains: PlatformShopDomainRow[] }>('/api/platform/shop-domains');
  // Reloaded in place, so a message under the changed address stays on screen.
  const reload = () => void platformApi<{ domains: PlatformShopDomainRow[] }>('/api/platform/shop-domains').then(setData, retry);
  return (
    <div className="flex flex-col gap-6" data-support-area="platform.shop-domains">
      <ConsolePageHeader title={t('title')} description={t('intro')} />
      {!!error && <ConsoleError message={t('loadFailed')} onRetry={retry} error={error} />}
      {!data && !error && <TableSkeleton columns={4} rows={3} />}
      {data?.domains.length === 0 && <ConsoleEmpty icon={Globe} title={t('empty')} body={t('emptyHelp')} />}
      {data?.domains.map((row) => <DomainCard key={row.id} row={row} onChanged={reload} />)}
    </div>
  );
}

export default function PlatformShopDomainsPage() {
  return <PlatformPermissionGate permission="health"><ShopDomainsContent /></PlatformPermissionGate>;
}
