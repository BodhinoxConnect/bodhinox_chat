'use client';

// Console: AI prices (permission 'ai_usage' to read: super_admin and billing). The price in effect for every model,
// in US dollars per million tokens, and the models used in the last 30 days that have no price ("price missing":
// their calls were stored without a cost). super_admin sets a price (permission 'ai_settings', with a reason,
// audited): it applies from now on; calls already made keep the cost they were stored with. OpenRouter chat prices are
// refreshed once a day; a change of more than half waits at the top of the page for a super_admin's answer.

import { useState } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { GroupedList, GroupedListRow } from '@/components/ui/grouped-list';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Textarea } from '@/components/ui/textarea';
import type { AiMissingPriceRow, AiPriceHoldRow, AiPriceRow } from '@/lib/platform/ai-usage';
import { microToDollarText, useUsd } from '../../../_components/ai-money';
import { PlatformApiError, platformApi, useErrorText, usePlatformData } from '../../../_components/platform-api';
import { PlatformPermissionGate, usePlatformCan } from '../../../_components/platform-role';
import {
  CardSkeleton, ConsoleDate, ConsoleError, ConsolePageHeader, ConsoleSection, ConsoleTable, NoticeMessage, StatusPill, Td, Th, Tr, type Notice,
} from '../../../_components/console-ui';

type Data = { prices: AiPriceRow[]; missing: AiMissingPriceRow[]; holds: AiPriceHoldRow[] };
type Kind = 'chat' | 'embedding';
type Draft = { provider: string; model: string; kind: Kind; input: string; output: string; reason: string };
const ERRORS = ['invalid', 'invalid_ai_price', 'reason_required', 'rate_limited', 'ai_price_hold_not_open', 'ai_price_hold_changed',
  'ai_price_hold_stale'] as const;
const PRICE = /^\d{1,7}(\.\d{1,6})?$/;
const EMPTY: Draft = { provider: '', model: '', kind: 'chat', input: '', output: '', reason: '' };

/** The exact price ("$0.125"), not rounded to cents: this is what gets approved. */
const exactUsd = (micro: number) => `$${microToDollarText(micro)}`;

function useHoldChange() {
  const t = useTranslations('Platform.aiPrices');
  return (h: AiPriceHoldRow) => t('holds.change', { fromIn: exactUsd(h.currentInput), fromOut: exactUsd(h.currentOutput),
    toIn: exactUsd(h.proposedInput), toOut: exactUsd(h.proposedOutput) });
}

/** When OpenRouter last showed the proposed price: an old one may be out of date (and cannot be approved after 48 hours). */
function LastChecked({ hold }: { hold: AiPriceHoldRow }) {
  const t = useTranslations('Platform.aiPrices');
  return <span className="text-footnote text-muted-foreground block">{t('holds.lastChecked')} <ConsoleDate value={hold.lastSeen} time /></span>;
}

/** Approve or dismiss one held change. The page shows the outcome: the list reloads after every answer. */
function HoldReview({ hold, onDone }: { hold: AiPriceHoldRow; onDone: (notice: Notice) => void }) {
  const t = useTranslations('Platform.aiPrices');
  const errorText = useErrorText();
  const change = useHoldChange();
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  const valid = reason.trim().length >= 10;

  async function answer(action: 'approve' | 'dismiss') {
    if (!valid) return;
    setBusy(true);
    setNotice(null);
    try {
      const result = await platformApi<{ approved: boolean }>('/api/platform/ai/usage/prices/holds', { method: 'POST', body: {
        id: hold.id, action, input: hold.proposedInput, output: hold.proposedOutput, reason: reason.trim() } });
      onDone({ text: result.approved ? t('holds.approved') : t('holds.dismissed') });
    } catch (e) {
      const failed = { text: errorText(e, ERRORS, (code) => t(`errors.${code}`)), error: true };
      // Answered elsewhere, or new numbers: show the list as it is now.
      if (e instanceof PlatformApiError && e.status === 409) onDone(failed);
      else setNotice(failed);
    } finally {
      setBusy(false);
    }
  }

  return (
    <ConsoleSection title={t('holds.reviewTitle')} description={<span className="break-all">{hold.model}</span>} testId="ai-price-hold-review">
      <div className="flex flex-col gap-4">
        <p className="text-sm">{change(hold)}<LastChecked hold={hold} /></p>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="ai-price-hold-reason">{t('fields.reason')}</Label>
          <Textarea id="ai-price-hold-reason" minLength={10} maxLength={500} value={reason} onChange={(e) => { setReason(e.target.value); setNotice(null); }} />
          {!valid && <p className="text-footnote text-muted-foreground">{t('reasonHelp')}</p>}
        </div>
        <NoticeMessage notice={notice} />
        <div className="flex flex-wrap gap-2">
          <Button type="button" disabled={busy || !valid} onClick={() => void answer('approve')}>{busy ? t('holds.working') : t('holds.approve')}</Button>
          <Button type="button" variant="outline" disabled={busy || !valid} onClick={() => void answer('dismiss')}>{t('holds.dismiss')}</Button>
        </div>
      </div>
    </ConsoleSection>
  );
}

function PriceEditor({ draft, setDraft, onSaved }: { draft: Draft; setDraft: (d: Draft) => void; onSaved: () => void }) {
  const t = useTranslations('Platform.aiPrices');
  const errorText = useErrorText();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => { setDraft({ ...draft, [key]: value }); setNotice(null); };
  const valid = /^[a-z0-9_]{1,64}$/.test(draft.provider.trim()) && /^\S{1,200}$/.test(draft.model.trim())
    && PRICE.test(draft.input.trim()) && PRICE.test(draft.output.trim()) && draft.reason.trim().length >= 10;

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (!valid) return;
    setBusy(true);
    setNotice(null);
    try {
      const result = await platformApi<{ changed: boolean }>('/api/platform/ai/usage/prices', { method: 'PUT', body: {
        provider: draft.provider.trim(), model: draft.model.trim(), kind: draft.kind, input: draft.input.trim(), output: draft.output.trim(),
        reason: draft.reason.trim() } });
      setNotice({ text: result.changed ? t('saved') : t('unchanged') });
      setDraft({ ...EMPTY });
      onSaved();
    } catch (e) {
      setNotice({ text: errorText(e, ERRORS, (code) => t(`errors.${code}`)), error: true });
    } finally {
      setBusy(false);
    }
  }

  return (
    <ConsoleSection title={t('editor.title')} description={t('editor.help')} testId="ai-price-editor">
      <form onSubmit={save} className="flex flex-col gap-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="ai-price-provider">{t('fields.provider')}</Label>
            <Input id="ai-price-provider" autoComplete="off" spellCheck={false} maxLength={64} placeholder="openrouter" value={draft.provider}
              onChange={(e) => set('provider', e.target.value.toLowerCase())} />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="ai-price-model">{t('fields.model')}</Label>
            <Input id="ai-price-model" autoComplete="off" spellCheck={false} maxLength={200} placeholder="anthropic/claude-haiku-5.5" value={draft.model}
              onChange={(e) => set('model', e.target.value)} />
          </div>
        </div>
        <div className="flex flex-col gap-1.5">
          <span className="text-sm font-medium">{t('fields.kind')}</span>
          <SegmentedControl aria-label={t('fields.kind')} value={draft.kind} onValueChange={(v) => set('kind', v)}
            options={(['chat', 'embedding'] as const).map((k) => ({ value: k, label: t(`kinds.${k}`) }))} />
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="ai-price-input">{t('fields.input')}</Label>
            <Input id="ai-price-input" inputMode="decimal" autoComplete="off" placeholder="0.15" value={draft.input} onChange={(e) => set('input', e.target.value)} />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="ai-price-output">{t('fields.output')}</Label>
            <Input id="ai-price-output" inputMode="decimal" autoComplete="off" placeholder="0.60" value={draft.output} onChange={(e) => set('output', e.target.value)} />
          </div>
        </div>
        <p className="text-footnote text-muted-foreground">{t('fields.priceHelp')}</p>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="ai-price-reason">{t('fields.reason')}</Label>
          <Textarea id="ai-price-reason" minLength={10} maxLength={500} value={draft.reason} onChange={(e) => set('reason', e.target.value)} />
          {draft.reason.trim().length < 10 && <p className="text-footnote text-muted-foreground">{t('reasonHelp')}</p>}
        </div>
        <NoticeMessage notice={notice} />
        <div><Button type="submit" disabled={busy || !valid}>{busy ? t('saving') : t('save')}</Button></div>
      </form>
    </ConsoleSection>
  );
}

function PricesContent() {
  const t = useTranslations('Platform.aiPrices');
  const format = useFormatter();
  const usd = useUsd();
  const canEdit = usePlatformCan('ai_settings');
  const { data, error, retry } = usePlatformData<Data>('/api/platform/ai/usage/prices');
  const [draft, setDraft] = useState<Draft>({ ...EMPTY });
  const change = useHoldChange();
  const [holdId, setHoldId] = useState<string | null>(null);
  const [holdNotice, setHoldNotice] = useState<Notice>(null);
  const selected = canEdit ? data?.holds.find((h) => h.id === holdId) : undefined;
  const edit = (d: Partial<Draft>) => {
    setDraft({ ...EMPTY, ...d });
    document.getElementById('ai-price-input')?.focus({ preventScroll: false });
  };

  return (
    <div className="flex flex-col gap-6" data-support-area="platform.ai.prices">
      <ConsolePageHeader title={t('title')} description={t('intro')} audited={canEdit} />
      {error ? <ConsoleError message={t('loadFailed')} onRetry={retry} error={error} /> : null}
      {!data && !error && <CardSkeleton count={2} />}
      {data && (
        <>
          <NoticeMessage notice={holdNotice} />
          {data.holds.length > 0 && (
            <div data-testid="ai-price-holds">
              <GroupedList header={<span className="flex items-center gap-2">{t('holds.title')} <StatusPill tone="amber">{data.holds.length}</StatusPill></span>}
                footer={t('holds.help')}>
                {data.holds.map((h) => (
                  <GroupedListRow key={h.id}
                    title={<span className="break-all">{h.model}</span>}
                    subtitle={<span className="whitespace-normal">{`${h.provider} · ${t(`kinds.${h.kind}`)} · ${change(h)}`}<LastChecked hold={h} /></span>}
                    onClick={canEdit ? () => { setHoldId(h.id); setHoldNotice(null); } : undefined}
                    trailing={canEdit ? <span className="text-primary text-sm font-medium">{t('holds.review')}</span> : undefined} />
                ))}
              </GroupedList>
            </div>
          )}
          {selected && (
            <HoldReview key={selected.id} hold={selected} onDone={(notice) => { setHoldId(null); setHoldNotice(notice); retry(); }} />
          )}

          {data.missing.length > 0 && (
            <div data-testid="ai-prices-missing">
              <GroupedList header={<span className="flex items-center gap-2">{t('missing.title')} <StatusPill tone="amber">{data.missing.length}</StatusPill></span>}
                footer={t('missing.help')}>
                {data.missing.map((m) => (
                  <GroupedListRow key={`${m.provider}:${m.model}:${m.kind}`}
                    title={<span className="break-all">{m.model}</span>}
                    subtitle={`${m.provider} · ${t(`kinds.${m.kind}`)} · ${t('missing.calls', { calls: format.number(m.calls) })}`}
                    onClick={canEdit ? () => edit({ provider: m.provider, model: m.model, kind: m.kind }) : undefined}
                    trailing={canEdit ? <span className="text-primary text-sm font-medium">{t('setPrice')}</span> : <ConsoleDate value={m.lastSeen} />} />
                ))}
              </GroupedList>
            </div>
          )}

          <ConsoleSection title={t('table.title')} description={<>{t('table.help')} {t('table.followNote')}</>} testId="ai-prices" bodyClassName="px-0 pb-0">
            <ConsoleTable label={t('table.title')} className="rounded-none border-x-0 border-b-0">
              <thead><tr>
                <Th>{t('columns.model')}</Th><Th hide="md">{t('columns.kind')}</Th><Th align="right">{t('columns.input')}</Th>
                <Th align="right" hide="lg">{t('columns.output')}</Th><Th hide="xl">{t('columns.since')}</Th>
                {canEdit && <Th align="right"><span className="sr-only">{t('edit')}</span></Th>}
              </tr></thead>
              <tbody>
                {data.prices.map((p) => (
                  <Tr key={p.id}>
                    <Td><span className="text-foreground font-medium break-all">{p.model}</span>
                      <span className="text-footnote text-muted-foreground block">{p.provider}</span></Td>
                    <Td hide="md">{t(`kinds.${p.kind}`)}</Td>
                    <Td align="right">{usd(p.inputMicroUsdPerMtok)}</Td>
                    <Td align="right" hide="lg">{usd(p.outputMicroUsdPerMtok)}</Td>
                    <Td hide="xl"><ConsoleDate value={p.effectiveFrom} />
                      <span className="text-footnote text-muted-foreground block">{t(`sources.${p.source}`)}</span></Td>
                    {canEdit && (
                      <Td align="right">
                        <Button type="button" variant="ghost" size="sm" className="min-h-11 sm:min-h-8"
                          onClick={() => edit({ provider: p.provider, model: p.model, kind: p.kind, input: microToDollarText(p.inputMicroUsdPerMtok),
                            output: microToDollarText(p.outputMicroUsdPerMtok) })}>
                          {t('edit')}
                        </Button>
                      </Td>
                    )}
                  </Tr>
                ))}
              </tbody>
            </ConsoleTable>
          </ConsoleSection>

          {canEdit && <PriceEditor draft={draft} setDraft={setDraft} onSaved={retry} />}
        </>
      )}
    </div>
  );
}

export default function PlatformAiPricesPage() {
  return <PlatformPermissionGate permission="ai_usage"><PricesContent /></PlatformPermissionGate>;
}
