'use client';

// The combined campaign report (v1.3-p): up to 20 WhatsApp campaigns, or the newest 20 of one template, added
// together. Pick, show, and download the same figures as CSV. Counts only, and the catalogue's own reason
// titles: Meta's error text is never shown.

import { useEffect, useState } from 'react';
import { Download } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';

import { DataTable, useReport } from '@/components/analytics/shared';
import { saveBlob } from '@/components/analytics/insights/csv';
import { SearchField } from '@/components/broadcasts/campaign-ui';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { InlineError } from '@/components/ui/inline-error';
import { OptionSelect } from '@/components/ui/option-select';
import { PageLoading } from '@/components/ui/page-loading';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { authFetch } from '@/lib/auth/client';
import type { CombinedReport } from '@/lib/broadcasts/combined-report';
import { createClient } from '@/lib/data/client';

/** The server's limit (COMBINED_CAMPAIGNS_MAX in lib/broadcasts/combined-report, which is server only). */
const MAX = 20;
const COUNT_KEYS = ['recipients', 'sent', 'delivered', 'read', 'replied', 'clicked', 'failed'] as const;

type Pickable = { id: string; name: string; template_name: string };

export function CombinedReportDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const t = useTranslations('Campaigns.combined');
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-support-area="campaigns.broadcasts.combined-report" className="max-h-[85vh] overflow-y-auto sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>{t('title')}</DialogTitle>
          <DialogDescription>{t('pickHint', { max: MAX })}</DialogDescription>
        </DialogHeader>
        {open && <Picker />}
      </DialogContent>
    </Dialog>
  );
}

function Picker() {
  const t = useTranslations('Campaigns.combined');
  const [mode, setMode] = useState<'pick' | 'template'>('pick');
  const [campaigns, setCampaigns] = useState<Pickable[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [search, setSearch] = useState('');
  const [picked, setPicked] = useState<string[]>([]);
  const [template, setTemplate] = useState('');
  // The report on screen; any change to the choice clears it.
  const [query, setQuery] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    createClient().from('broadcasts').select('id,name,template_name,created_at').eq('channel', 'whatsapp').neq('status', 'draft')
      .order('created_at', { ascending: false }).limit(100)
      .then(({ data, error }) => {
        if (!live) return;
        setFailed(!!error);
        setCampaigns((data as Pickable[] | null) ?? []);
      });
    return () => { live = false; };
  }, [attempt]);

  if (failed) return <InlineError onRetry={() => { setFailed(false); setCampaigns(null); setAttempt((n) => n + 1); }} />;
  if (!campaigns) return <PageLoading />;
  if (!campaigns.length) return <p className="py-8 text-center text-sm text-muted-foreground">{t('empty')}</p>;

  const term = search.trim().toLowerCase();
  const listed = campaigns.filter((c) => !term || c.name.toLowerCase().includes(term) || c.template_name.toLowerCase().includes(term));
  const templates = [...new Set(campaigns.map((c) => c.template_name))].sort();
  const choice = mode === 'pick' ? (picked.length ? `ids=${picked.join(',')}` : null) : template ? new URLSearchParams({ template }).toString() : null;
  const toggle = (id: string, on: boolean) => {
    setPicked((ids) => (on ? [...ids, id].slice(0, MAX) : ids.filter((x) => x !== id)));
    setQuery(null);
  };

  return (
    <div className="min-w-0 space-y-4">
      <SegmentedControl aria-label={t('title')} value={mode} onValueChange={(next) => { setMode(next); setQuery(null); }}
        options={[{ value: 'pick', label: t('modePick') }, { value: 'template', label: t('modeTemplate') }]} />
      {mode === 'pick' ? (
        <div className="space-y-2">
          <SearchField ariaLabel={t('search')} placeholder={t('search')} value={search} onChange={setSearch} />
          <ul className="max-h-56 divide-y divide-border overflow-y-auto rounded-xl border border-border">
            {listed.map((c) => (
              <li key={c.id}>
                <label className="flex min-h-11 cursor-pointer items-center gap-3 px-3 py-1.5 text-sm">
                  <Checkbox checked={picked.includes(c.id)} disabled={!picked.includes(c.id) && picked.length >= MAX}
                    onCheckedChange={(on) => toggle(c.id, on === true)} />
                  <span className="min-w-0">
                    <span className="block truncate text-foreground">{c.name}</span>
                    <small className="block truncate text-xs text-muted-foreground">{c.template_name}</small>
                  </span>
                </label>
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <OptionSelect aria-label={t('modeTemplate')} value={template} className="h-11"
          onValueChange={(value) => { setTemplate(value); setQuery(null); }}
          options={[{ value: '', label: t('chooseTemplate') }, ...templates.map((name) => ({ value: name, label: name }))]} />
      )}
      <div className="flex flex-wrap items-center gap-3">
        <Button className="min-h-11 sm:min-h-9" disabled={!choice} onClick={() => setQuery(choice)}>{t('show')}</Button>
        {!choice && <p className="text-sm text-muted-foreground">{t('selectOne')}</p>}
      </div>
      {query && <Result query={query} />}
    </div>
  );
}

function Result({ query }: { query: string }) {
  const t = useTranslations('Campaigns.combined');
  const report = useReport<{ combined: CombinedReport }>('campaigns/combined', query);
  const [csvError, setCsvError] = useState(false);
  const download = async () => {
    setCsvError(false);
    try {
      const res = await authFetch(`/api/analytics/campaigns/combined/export?${query}`, { cache: 'no-store' });
      if (!res.ok) throw new Error('export');
      saveBlob(await res.blob(), 'campaigns-combined.csv');
    } catch {
      setCsvError(true);
    }
  };
  if (report.error) return <InlineError onRetry={report.retry} />;
  if (!report.data) return <PageLoading />;
  return (
    <div className="space-y-4">
      <CombinedReportView report={report.data.combined} />
      <div className="flex flex-wrap items-center gap-3">
        <Button variant="outline" className="min-h-11 sm:min-h-9" onClick={download}><Download aria-hidden />{t('downloadCsv')}</Button>
        {csvError && <p role="alert" className="text-sm text-destructive">{t('csvFailed')}</p>}
      </div>
    </div>
  );
}

/** The figures of a loaded report. */
export function CombinedReportView({ report }: { report: CombinedReport }) {
  const t = useTranslations('Campaigns.combined');
  const tr = useTranslations('FailureReasons.reasons');
  const format = useFormatter();
  const n = (value: number) => format.number(value);
  if (!report.campaigns.length) return <p className="py-6 text-center text-sm text-muted-foreground">{t('empty')}</p>;
  const rate = (key: (typeof COUNT_KEYS)[number]) => {
    const value = key === 'recipients' || key === 'sent' ? null : report.rates[key];
    return value === null ? null : format.number(value, { style: 'percent', maximumFractionDigits: 1 });
  };
  const unique = [['uniqueContacts', report.unique.contacts], ['uniqueDelivered', report.unique.delivered], ['uniqueFailed', report.unique.failed]] as const;
  return (
    <div className="space-y-4">
      {report.truncated && <p role="status" className="text-sm text-muted-foreground">{t('truncated', { max: MAX })}</p>}
      <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {[...COUNT_KEYS.map((key) => ({ key, label: t(`totals.${key}`), value: report.totals[key], share: rate(key) })),
          ...unique.map(([key, value]) => ({ key, label: t(key), value, share: null }))].map((s) => (
          <div key={s.key} className="rounded-xl border border-border bg-card p-3">
            <dt className="text-xs text-muted-foreground">{s.label}</dt>
            <dd className="text-lg font-semibold tabular-nums text-foreground">
              {n(s.value)}{s.share && <span className="ms-1.5 text-xs font-normal text-muted-foreground">{s.share}</span>}
            </dd>
          </div>
        ))}
      </dl>
      {report.reasons.length > 0 && (
        <section className="space-y-2">
          <h3 className="text-sm font-semibold text-foreground">{t('reasonsTitle')}</h3>
          <ul className="divide-y divide-border rounded-xl border border-border text-sm">
            {report.reasons.map((r) => (
              <li key={`${r.code ?? ''}-${r.reason}`} className="flex items-start justify-between gap-3 px-3 py-2">
                <span className="min-w-0">
                  <span className="block text-foreground">{tr(`${r.reason}.title`)}{r.code !== null && <small className="ms-1.5 text-xs text-muted-foreground">{r.code}</small>}</span>
                  <small className="block text-xs text-muted-foreground">{tr(`${r.reason}.advice`)}</small>
                </span>
                <span className="tabular-nums">{n(r.count)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
      <section className="space-y-2">
        <h3 className="text-sm font-semibold text-foreground">{t('campaignsTitle')}</h3>
        <DataTable caption={t('campaignsTitle')} columns={[t('campaign'), ...COUNT_KEYS.map((key) => t(`totals.${key}`))]}
          rows={report.campaigns.map((c) => [c.name, ...COUNT_KEYS.map((key) => n(c[key]))])} />
      </section>
    </div>
  );
}
