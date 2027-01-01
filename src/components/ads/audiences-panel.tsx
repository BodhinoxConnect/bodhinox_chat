'use client';

// Ads → Audiences: Meta custom audiences built in Bodhinox. A customer list is
// a contact segment uploaded to Meta (hashed) and re-uploaded every 6 hours; a
// lookalike reaches people like those in a customer list. Every member sees
// the list; admins create, sync, re-check and remove (the audience itself stays
// in the Meta ad account). Ads use them from the Create ad dialog, which a ready
// one can also open with itself already included.

import { useCallback, useEffect, useState } from 'react';
import { Camera, ExternalLink, Globe, Loader2, Megaphone, RefreshCw, ThumbsUp, Trash2, UserSearch, Users, type LucideIcon } from 'lucide-react';
import { AdsIcon, AdsList, AdsRow, LoadingRows, type RowAction } from '@/components/ads/ads-ui';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { EmptyState } from '@/components/ui/empty-state';
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { InlineError } from '@/components/ui/inline-error';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { OptionSelect } from '@/components/ui/option-select';
import { authFetch } from '@/lib/auth/client';
import { fetchSegments, type SegmentSummary } from '@/lib/audience/client';
import { cn } from '@/lib/utils';
import type { LinkedAdAccount } from '@/lib/meta-ads/accounts';
import type { AudienceDto } from '@/lib/meta-ads/audiences';
import { ChoiceList, ChoiceRow } from '@/components/ui/choice-list';
import { formatNumber } from './ads-shared';

const POLL_MS = 5_000;
const MAX_POLLS = 60;

// The row's icon: by kind, and for rule audiences by where the people come from.
const ICONS: Record<'customer_list' | 'lookalike' | 'page' | 'instagram' | 'pixel', LucideIcon> = {
  customer_list: Users,
  lookalike: UserSearch,
  page: ThumbsUp,
  instagram: Camera,
  pixel: Globe,
};

async function post(body: Record<string, unknown>): Promise<{ audience?: AudienceDto }> {
  const res = await authFetch('/api/meta-ads/audiences', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const payload = await res.json().catch(() => ({}));
  // Meta ads routes answer { error: <code>, message }.
  if (!res.ok) throw Object.assign(new Error('failed'), { code: typeof payload.error === 'string' ? payload.error : undefined });
  return payload;
}

export function AudiencesPanel({ canManage, accounts, addTo = accounts, refreshKey = 0, adding, onAddingChange, onCreateAd }: {
  canManage: boolean; accounts: LinkedAdAccount[]; refreshKey?: number;
  /** The ad accounts a new audience can be made in: those whose login works. */
  addTo?: LinkedAdAccount[];
  adding: boolean; onAddingChange: (open: boolean) => void;
  /** Left out when this member cannot add ads. */
  onCreateAd?: (audience: { id: string; adAccountId: string }) => void;
}) {
  const t = useTranslations('Ads.audiences');
  const tAds = useTranslations('Ads');
  const confirm = useConfirm();
  const { formatWith } = useWorkspaceTime();
  const [audiences, setAudiences] = useState<AudienceDto[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [lookalikeOf, setLookalikeOf] = useState<AudienceDto | null>(null);
  const canAdd = canManage && addTo.length > 0;
  const creating = lookalikeOf ? { kind: 'lookalike' as const, origin: lookalikeOf }
    : adding && canAdd ? { kind: 'customer_list' as const } : null;
  const closeDialog = () => { setLookalikeOf(null); onAddingChange(false); };

  // A list already on screen stays when a refresh fails.
  const load = useCallback(async () => {
    setFailed(false);
    try {
      const res = await authFetch('/api/meta-ads/audiences', { cache: 'no-store' });
      if (!res.ok) throw new Error();
      setAudiences(((await res.json()) as { audiences: AudienceDto[] }).audiences);
    } catch {
      setFailed(true);
    }
  }, []);
  useEffect(() => { void load(); }, [load, refreshKey]);

  const running = audiences?.some((a) => a.status === 'queued') ?? false;
  useEffect(() => {
    if (!running) return;
    let polls = 0;
    const timer = setInterval(() => { polls += 1; if (polls > MAX_POLLS) clearInterval(timer); else void load(); }, POLL_MS);
    return () => clearInterval(timer);
  }, [running, load]);

  const act = async (audience: AudienceDto, body: Record<string, unknown>) => {
    setBusy(audience.id);
    try {
      const result = await post({ id: audience.id, ...body });
      if (body.action === 'remove') setAudiences((list) => list?.filter((a) => a.id !== audience.id && a.originId !== audience.id) ?? null);
      else if (result.audience) setAudiences((list) => list?.map((a) => (a.id === audience.id ? result.audience! : a)) ?? null);
      if (body.action === 'recheck') toast.message(result.audience?.status === 'unknown' ? t('stillUnknown') : t('found'));
    } catch {
      toast.error(t('actionFailed'));
    } finally {
      setBusy(null);
    }
  };

  const size = (a: AudienceDto) => a.matchedLower === null && a.matchedUpper === null ? '—'
    : a.matchedUpper && a.matchedLower !== a.matchedUpper
      ? t('sizeRange', { lower: formatNumber(a.matchedLower ?? 0), upper: formatNumber(a.matchedUpper) })
      : formatNumber(a.matchedLower ?? a.matchedUpper ?? 0);
  const accountName = (id: string) => accounts.find((a) => a.adAccountId === id)?.name ?? id;
  const remove = async (a: AudienceDto) => {
    if (await confirm({ title: t('removeTitle', { name: a.name }), body: t('removeBody'), confirmLabel: t('removeAction'), destructive: true })) {
      await act(a, { action: 'remove' });
    }
  };

  const source = (a: AudienceDto) => a.kind === 'customer_list'
    ? t('fromSegment', { segment: a.segmentName ?? t('segmentDeleted') })
    : a.kind === 'lookalike' ? t('lookalikeOf', { percent: a.lookalikePercent ?? 1, country: a.lookalikeCountry ?? '' })
    : t(`ruleOf.${a.ruleSource ?? 'page'}`, { days: a.retentionDays ?? 30 });
  const history = (a: AudienceDto) => [
    a.kind === 'customer_list' && a.uploadedCount !== null ? t('uploaded', { count: formatNumber(a.uploadedCount) }) : null,
    a.lastSyncedAt ? t('synced', { at: formatWith(a.lastSyncedAt, { month: 'short', day: 'numeric' }) }) : null,
  ].filter(Boolean).join(' · ');

  const chip = (a: AudienceDto) => a.status === 'ready' ? undefined : (
    <span className={cn('rounded-full px-2 py-0.5 text-xs font-medium',
      a.status === 'failed' ? 'bg-destructive/10 text-destructive'
        : a.status === 'unknown' ? 'bg-amber-500/10 text-amber-700 dark:text-amber-300'
        : 'bg-muted text-muted-foreground')}>
      {a.status === 'queued' && <Loader2 className="me-1 inline size-3 animate-spin" />}
      {t(`status.${a.status}`)}
    </span>
  );

  const problem = (a: AudienceDto) => {
    if (a.status === 'failed' && a.lastErrorCode) {
      return (
        <p className="text-destructive">
          {a.lastErrorCode === 'terms_not_accepted' ? (
            <>
              {t('errors.terms_not_accepted')}{' '}
              <a href={`https://business.facebook.com/ads/manage/customaudiences/tos/?act=${encodeURIComponent(a.adAccountId)}`}
                target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 font-medium underline">
                {t('acceptTerms')} <ExternalLink className="size-3" />
              </a>
            </>
          ) : t.has(`errors.${a.lastErrorCode}`) ? t(`errors.${a.lastErrorCode}`) : t('errors.generic', { code: a.lastErrorCode })}
        </p>
      );
    }
    if (a.status === 'ready' && a.lastErrorCode === 'empty_segment') {
      return <p className="text-amber-700 dark:text-amber-300">{t('errors.empty_segment')}</p>;
    }
    return undefined;
  };

  const menu = (a: AudienceDto): RowAction[] => {
    const list: RowAction[] = [];
    const disabled = busy === a.id;
    if (onCreateAd && a.status === 'ready') {
      list.push({ label: tAds('links.adWithAudience'), icon: <Megaphone className="size-4" aria-hidden />, onSelect: () => onCreateAd({ id: a.id, adAccountId: a.adAccountId }) });
    }
    if (a.kind === 'customer_list') {
      list.push({ label: t('autoSync'), checked: a.autoSync, disabled, onSelect: () => void act(a, { action: 'auto_sync', autoSync: !a.autoSync }) });
      if (a.metaAudienceId && (a.status === 'ready' || a.status === 'failed')) {
        list.push({ label: t('syncNow'), icon: <RefreshCw className="size-4" aria-hidden />, disabled, onSelect: () => void act(a, { action: 'sync' }) });
      }
      if (a.status === 'ready') list.push({ label: t('makeLookalike'), icon: <Users className="size-4" aria-hidden />, onSelect: () => setLookalikeOf(a) });
    }
    if (a.status !== 'unknown') list.push({ label: t('removeAction'), icon: <Trash2 className="size-4" aria-hidden />, destructive: true, disabled, onSelect: () => void remove(a) });
    return list;
  };

  const row = (a: AudienceDto) => {
    const matched = size(a);
    const past = history(a);
    const from = source(a);
    // A rule audience is often named after its source; do not say it twice.
    const line = [from === a.name ? null : from, accounts.length > 1 ? accountName(a.adAccountId) : null].filter(Boolean).join(' · ');
    const icon = ICONS[a.kind === 'customer_list' || a.kind === 'lookalike' ? a.kind : a.ruleSource ?? 'page'];
    return (
      <AdsRow
        key={a.id}
        leading={<AdsIcon icon={icon} />}
        name={a.name}
        badge={chip(a)}
        detail={line || past ? (
          <>
            {line && <p>{line}</p>}
            {past && <p>{past}</p>}
          </>
        ) : undefined}
        note={problem(a)}
        value={matched === '—' ? undefined : (
          <span className="flex flex-wrap items-baseline gap-x-1.5 sm:flex-col sm:items-end sm:gap-x-0">
            <span className="text-[15px] font-semibold text-foreground">{matched}</span>
            <span className="text-xs">{t('matched')}</span>
          </span>
        )}
        action={canManage && a.status === 'unknown' ? (
          // An unclear outcome keeps both ways out in sight.
          <>
            <Button type="button" size="sm" variant="outline" disabled={busy === a.id} onClick={() => void act(a, { action: 'recheck' })}>{t('recheck')}</Button>
            <Button type="button" size="sm" variant="ghost" disabled={busy === a.id} onClick={() => void remove(a)}>{t('removeAction')}</Button>
          </>
        ) : undefined}
        actions={canManage ? menu(a) : undefined}
        actionsLabel={tAds('actionsFor', { name: a.name })}
      />
    );
  };

  // The same cases problem() explains, plus an unclear outcome.
  const needsPerson = (a: AudienceDto) => a.status === 'failed' || a.status === 'unknown'
    || (a.status === 'ready' && a.lastErrorCode === 'empty_segment');
  const attention = audiences?.filter(needsPerson) ?? [];
  const rest = audiences?.filter((a) => !needsPerson(a)) ?? [];
  const unknownHelp = audiences?.some((a) => a.status === 'unknown') && <p className="text-xs text-muted-foreground">{t('unknownHelp')}</p>;

  return (
    <section data-support-area="ads.audiences" aria-label={t('title')} className="space-y-3" data-testid="ads-audiences">
      <p className="text-sm text-muted-foreground">{t('description')}</p>

      {audiences === null ? (
        failed ? <InlineError message={tAds('loadFailed')} onRetry={() => void load()} /> : <LoadingRows rows={3} />
      ) : audiences.length === 0 ? (
        <div className="rounded-group border border-separator bg-grouped-surface">
          <EmptyState icon={Users} title={t('emptyTitle')} body={t('emptyBody')}
            action={canAdd ? <Button type="button" size="sm" variant="outline" onClick={() => onAddingChange(true)}>{t('new')}</Button> : undefined} />
        </div>
      ) : attention.length === 0 ? (
        <AdsList>{rest.map(row)}</AdsList>
      ) : (
        <>
          <AdsList title={t('needsAttention')}>{attention.map(row)}</AdsList>
          {unknownHelp}
          {rest.length > 0 && <div className="pt-3"><AdsList title={t('others')}>{rest.map(row)}</AdsList></div>}
        </>
      )}
      <p className="text-xs text-muted-foreground">{t('privacy')}</p>

      {creating && (
        <NewAudienceDialog
          key={creating.kind}
          creating={creating}
          accounts={addTo}
          onClose={closeDialog}
          onCreated={(audience) => { setAudiences((list) => [audience, ...(list ?? [])]); closeDialog(); }}
        />
      )}
    </section>
  );
}

const COUNTRIES = ['IN', 'US', 'GB', 'AE', 'SA', 'SG', 'AU', 'CA', 'DE', 'ID', 'MY', 'PH', 'BR', 'MX', 'ZA', 'NG', 'KE'];

function NewAudienceDialog({ creating, accounts, onClose, onCreated }: {
  creating: { kind: 'customer_list' } | { kind: 'lookalike'; origin: AudienceDto };
  accounts: LinkedAdAccount[];
  onClose: () => void;
  onCreated: (audience: AudienceDto) => void;
}) {
  const tAds = useTranslations('Ads');
  const t = useTranslations('Ads.audiences');
  const lookalike = creating.kind === 'lookalike' ? creating.origin : null;
  const [segments, setSegments] = useState<SegmentSummary[] | null>(null);
  const [segmentsFailed, setSegmentsFailed] = useState(false);
  const [segmentsTry, setSegmentsTry] = useState(0);
  const [segmentId, setSegmentId] = useState('');
  const [adAccountId, setAdAccountId] = useState(lookalike?.adAccountId ?? accounts.find((a) => a.isPrimary)?.adAccountId ?? accounts[0]?.adAccountId ?? '');
  const [name, setName] = useState(lookalike ? t('lookalikeName', { name: lookalike.name, percent: 1 }) : '');
  const [country, setCountry] = useState(lookalike?.lookalikeCountry ?? 'IN');
  const [percent, setPercent] = useState(1);
  const [autoSync, setAutoSync] = useState(true);
  // Where a new (non-lookalike) audience comes from: your contacts, or a rule Meta keeps up to date.
  const [source, setSource] = useState<'contacts' | 'page' | 'instagram' | 'pixel'>('contacts');
  const [retention, setRetention] = useState(90);
  const [pixelId, setPixelId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (lookalike) return;
    fetchSegments().then(setSegments).catch(() => setSegmentsFailed(true));
  }, [lookalike, segmentsTry]);

  const valid = name.trim().length > 0 && !!adAccountId
    && (lookalike ? true : source === 'contacts' ? !!segmentId : source === 'pixel' ? /^\d{1,32}$/.test(pixelId.trim()) : true);
  const submit = async () => {
    if (!valid) return;
    setBusy(true);
    setError(null);
    try {
      const body = lookalike
        ? { action: 'create', kind: 'lookalike', adAccountId, name: name.trim(), originId: lookalike.id, country, percent }
        : source === 'contacts' ? { action: 'create', kind: 'customer_list', adAccountId, name: name.trim(), segmentId, autoSync }
        : source === 'pixel' ? { action: 'create', kind: 'website', adAccountId, name: name.trim(), pixelId: pixelId.trim(), retentionDays: retention }
        : { action: 'create', kind: 'engagement', adAccountId, name: name.trim(), source, retentionDays: retention };
      const result = await post(body);
      toast.success(t('created'));
      onCreated(result.audience!);
    } catch (e) {
      const code = (e as { code?: string }).code;
      setError(code === 'name_taken' ? t('errors.name_taken') : code === 'limit_reached' ? t('errors.limit_reached')
        : code === 'missing_scope' ? t('errors.missing_scope') : code === 'all_chats_only' ? t('errors.all_chats_only') : t('actionFailed'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet open onOpenChange={(next) => { if (!next && !busy) onClose(); }}>
      <SheetContent size="md" className="w-full gap-0 p-0" data-testid="new-audience-dialog">
        <SheetHeader className="pe-12">
          <SheetTitle>{lookalike ? t('newLookalikeTitle') : t('new')}</SheetTitle>
          <SheetDescription>{lookalike ? t('newLookalikeDescription', { name: lookalike.name }) : source === 'contacts' ? t('newDescription') : t('newRuleDescription')}</SheetDescription>
        </SheetHeader>
        {/* Only this part scrolls, so the buttons are always in sight. */}
        <div className="slim-scroll min-h-0 flex-1 space-y-4 overflow-y-auto px-4 pb-1 [@media(max-height:720px)]:space-y-3">
          {!lookalike && (
            <div data-testid="audience-source">
              <ChoiceList label={t('source')}>
                {(['contacts', 'page', 'instagram', 'pixel'] as const).map((k) => (
                  <ChoiceRow key={k} name="audience-source" value={k} checked={source === k} onChoose={() => setSource(k)}
                    label={t(`sources.${k}.title`)} help={t(`sources.${k}.body`)} />
                ))}
              </ChoiceList>
              {source === 'page' && accounts.some((a) => a.connectionId) && <p role="status" className="mt-2 text-xs text-muted-foreground">{t('firstPageOnly')}</p>}
            </div>
          )}
          {!lookalike && source !== 'contacts' && (
            <div className="grid gap-4 sm:grid-cols-2">
              {source === 'pixel' && (
                <div className="space-y-1">
                  <Label htmlFor="audience-pixel">{t('pixel')}</Label>
                  <Input id="audience-pixel" inputMode="numeric" value={pixelId} onChange={(e) => setPixelId(e.target.value)} placeholder="1234567890" />
                  <p className="text-xs text-muted-foreground">{t('pixelHelp')}</p>
                </div>
              )}
              <div className="space-y-1">
                <Label htmlFor="audience-retention">{t('retention')}</Label>
                <OptionSelect id="audience-retention" value={String(retention)} onValueChange={(v) => setRetention(Number(v))}
                  options={[30, 60, 90, 180, 365].map((d) => ({ value: String(d), label: t('days', { days: d }) }))} />
              </div>
            </div>
          )}
          {!lookalike && source === 'contacts' && (
            <div className="space-y-1">
              <Label htmlFor="audience-segment">{t('segment')}</Label>
              {segmentsFailed ? <InlineError className="py-3" message={tAds('loadFailed')} onRetry={() => { setSegmentsFailed(false); setSegmentsTry((n) => n + 1); }} />
                : segments === null ? <Loader2 className="size-4 animate-spin text-muted-foreground" />
                : segments.length === 0 ? <p className="text-xs text-muted-foreground">{t('noSegments')}</p>
                : (
                  <OptionSelect id="audience-segment" value={segmentId} placeholder={t('chooseSegment')}
                    onValueChange={(v) => { setSegmentId(v); if (!name) setName(segments.find((s) => s.id === v)?.name ?? ''); }}
                    options={segments.map((s) => ({ value: s.id, label: s.name }))} />
                )}
              <p className="text-xs text-muted-foreground">{t('segmentHelp')}</p>
            </div>
          )}
          <div className={cn('grid gap-4', !lookalike && accounts.length > 1 && 'sm:grid-cols-2')}>
            <div className="min-w-0 space-y-1">
              <Label htmlFor="audience-name">{t('name')}</Label>
              <Input id="audience-name" value={name} maxLength={200} onChange={(e) => setName(e.target.value)} />
            </div>
            {!lookalike && accounts.length > 1 && (
              <div className="min-w-0 space-y-1">
                <Label htmlFor="audience-account">{t('adAccount')}</Label>
                <OptionSelect id="audience-account" value={adAccountId} onValueChange={setAdAccountId}
                  options={accounts.map((a) => ({ value: a.adAccountId, label: a.name ?? a.adAccountId }))} />
              </div>
            )}
          </div>
          {lookalike ? (
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor="audience-country">{t('country')}</Label>
                <OptionSelect id="audience-country" value={country} onValueChange={setCountry}
                  options={[...new Set([country, ...COUNTRIES])].map((c) => ({ value: c, label: c }))} />
              </div>
              <div className="space-y-1">
                <Label htmlFor="audience-percent">{t('size')}</Label>
                <OptionSelect id="audience-percent" value={String(percent)}
                  onValueChange={(v) => { const p = Number(v); setPercent(p); setName(t('lookalikeName', { name: lookalike.name, percent: p })); }}
                  options={Array.from({ length: 10 }, (_, i) => i + 1).map((p) => ({ value: String(p), label: t('percent', { percent: p }) }))} />
                <p className="text-xs text-muted-foreground">{t('sizeHelp')}</p>
              </div>
            </div>
          ) : source === 'contacts' && (
            <label className="flex items-center gap-2 text-sm text-foreground">
              <Switch checked={autoSync} onCheckedChange={setAutoSync} aria-label={t('autoSync')} />
              {t('autoSyncHelp')}
            </label>
          )}
          {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
        </div>
        <SheetFooter className="flex-row justify-end">
          <Button type="button" variant="outline" onClick={onClose} disabled={busy}>{t('cancel')}</Button>
          <Button type="button" onClick={() => void submit()} disabled={!valid || busy}>
            {busy && <Loader2 className="size-4 animate-spin" />} {t('create')}
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
