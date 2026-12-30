'use client';

/**
 * Automation › Keywords (ManyChat's Keywords tab): every word that starts a flow or a rule, on
 * both channels, in one table. Each row says how the word is matched, where it is listened for
 * (a DM, a comment, a story reply, a Live comment), the channel, the automation it starts and
 * whether that automation is live. A word that starts two live automations on the same channel
 * is flagged, so one message does not set off both. "Add keyword" makes a flow that starts on
 * the word and opens it. A06, while its switch is on: the one switch for all keyword replies in chats, and at a clash of
 * flows, as far as it is live, a button to the window that says which one answers first. Reads the same APIs as the Automation list; they enforce role and tenancy.
 */

import { SlidingPill } from '@/components/ui/sliding-pill';
import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { AlertTriangle, ArrowRightToLine, Ban, Check, ChevronRight, Equal, Layers, ListPlus, Loader2, Plus, Search, TextSearch, Type, WholeWord } from 'lucide-react';

/** The tile shows how the word matches, so rows differ at a glance. */
const MATCH_ICON: Record<string, typeof Equal> = { exact: Equal, contains: TextSearch, word: WholeWord, starts_with: ArrowRightToLine, not_contains: Ban, exclude: Ban, also: ListPlus };

import { authFetch } from '@/lib/auth/client';
import { channelPath } from '@/lib/channels/routes';
import { cn } from '@/lib/utils';
import type { Channel } from '@/types';
import { useCan } from '@/hooks/use-can';
import { useWorkspaceChannels } from '@/hooks/use-workspace-channels';
import { navChannels } from '@/components/layout/sections';
import { useHeaderActions } from '@/components/layout/header-slot';
import { AutomationRail, type RailEntry } from '@/components/flows/flow-list';
import { ChannelGlyph } from '@/components/inbox/channel-glyph';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { EmptyState } from '@/components/ui/empty-state';
import { GatedButton } from '@/components/ui/gated-button';
import { InlineError } from '@/components/ui/inline-error';
import { Input } from '@/components/ui/input';
import { PageLoading } from '@/components/ui/page-loading';
import { FlowOrderDialog, type FlowOrderRequest } from '@/components/flows/flow-order-dialog';
import { KeywordRepliesCard, useFlowToolsState } from './flow-tools';
import { automationItems, type FlowRow, type RuleRow } from './automation-items';
import { keywordRows, type KeywordPlace, type KeywordRow } from './keyword-rows';

type MatchChoice = 'contains' | 'exact' | 'word' | 'starts_with';
const MATCH_CHOICES: readonly MatchChoice[] = ['contains', 'exact', 'word', 'starts_with'];
/** The kind of start a word in each place belongs to, for the order window. */
const PLACE_KIND: Record<KeywordPlace, FlowOrderRequest['kind']> = { dm: 'keyword', comment: 'ig_comment', story: 'ig_story_reply', live: 'ig_live_comment' };
const ROW_GRID = 'lg:grid-cols-[minmax(0,1.4fr)_minmax(0,0.8fr)_minmax(0,0.9fr)_minmax(0,1.6fr)_64px_20px]';

export function KeywordList() {
  const t = useTranslations('AutomationKeywords');
  const tChannel = useTranslations('Inbox.channel');
  const tGate = useTranslations('GatedButton');
  const tManage = useTranslations('AutomationList.manage');
  const router = useRouter();
  const { tools, failed: toolsFailed, retry: retryTools } = useFlowToolsState(true);
  // Live flows whose draft starts on the same as what is live. This table shows drafts, so only their clashes are sure.
  const sure = new Set(tools?.settings.live_flows?.filter((flow) => !flow.draft_differs).map((flow) => flow.id));
  const admin = useCan('edit-settings');
  const [ordering, setOrdering] = useState<FlowOrderRequest | null>(null);
  const canCreate = useCan('send-messages');
  const { data: channelData } = useWorkspaceChannels();
  const channels = navChannels(channelData?.enabled);
  const [flows, setFlows] = useState<FlowRow[]>([]);
  const [rules, setRules] = useState<RuleRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [retry, setRetry] = useState(0);
  const [query, setQuery] = useState('');
  const [channelFilter, setChannelFilter] = useState<'all' | Channel>('all');
  const [clashOnly, setClashOnly] = useState(false);
  const [adding, setAdding] = useState(false);
  const headerActions = useHeaderActions();

  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const [flowsRes, rulesRes] = await Promise.all([
          authFetch('/api/flows', { cache: 'no-store' }),
          authFetch('/api/automations', { cache: 'no-store' }),
        ]);
        if (!flowsRes.ok) throw new Error(String(flowsRes.status));
        const flowsJson = (await flowsRes.json()) as { flows?: FlowRow[] };
        // Rules are a part of the table: a failure leaves them out, the flows still list.
        const rulesJson = rulesRes.ok ? ((await rulesRes.json()) as { automations?: RuleRow[] }) : {};
        if (!live) return;
        setFlows(flowsJson.flows ?? []);
        setRules(rulesJson.automations ?? []);
        setLoadError(false);
      } catch {
        if (live) setLoadError(true);
      } finally {
        if (live) setLoading(false);
      }
    })();
    return () => { live = false; };
  }, [retry]);

  const rows = useMemo(() => keywordRows(automationItems(flows, rules, [])), [flows, rules]);
  const clashCount = useMemo(() => new Set(rows.filter((r) => r.clashes.length).map((r) => `${r.channel}|${r.keyword.toLowerCase()}`)).size, [rows]);
  const visible = rows.filter((row) =>
    (channelFilter === 'all' || row.channel === channelFilter)
    && (!clashOnly || row.clashes.length > 0)
    && (!query.trim() || `${row.keyword} ${row.item.name}`.toLowerCase().includes(query.trim().toLowerCase())));

  const open = (row: KeywordRow) => router.push(row.item.kind === 'rule'
    ? channelPath(row.channel, 'automations', row.item.id)
    : channelPath(row.channel, 'flows', row.item.id));

  if (loading) return <PageLoading />;
  if (loadError) return <InlineError message={t('loadError')} onRetry={() => { setLoading(true); setRetry((n) => n + 1); }} />;

  const empty = rows.length === 0;
  const pick = (value: 'all' | Channel | 'clashes') => {
    if (value === 'clashes') { setClashOnly(true); setChannelFilter('all'); return; }
    setClashOnly(false); setChannelFilter(value);
  };
  const railEntries: RailEntry[] = [
    { key: 'all', label: t('railAll'), icon: Layers, count: rows.length, selected: !clashOnly && channelFilter === 'all', onPick: () => pick('all') },
    ...(channels.length > 1 ? channels.map((c) => ({
      key: c, label: tChannel(c), icon: c, count: rows.filter((r) => r.channel === c).length,
      selected: !clashOnly && channelFilter === c, onPick: () => pick(c),
    })) : []),
    ...(clashCount > 0 ? [{ key: 'clashes', label: t('clashes'), icon: AlertTriangle, count: clashCount, selected: clashOnly, onPick: () => pick('clashes') }] : []),
  ];
  const newButton = (labelClass: string) => (
    <GatedButton canAct={canCreate} gateReason={tGate('reasons.createKeywords')} onClick={() => setAdding(true)} className="h-8 shrink-0 rounded-lg px-3 text-[13px]">
      <Plus className="h-4 w-4" /><span className={labelClass}>{t('new')}</span>
    </GatedButton>
  );

  return (
    // The Inbox shell, as Automations: a rail (desktop), a slim bar with the list's search, then soft rows.
    <div data-support-area="automation.keywords" className="studio-fill flex min-h-0 min-w-0 flex-1 flex-col" data-testid="keywords-page">
      <h1 className="sr-only">{t('title')}</h1>
      <div className="flex min-h-0 flex-1">
        {!empty && <div data-support-area="automation.keywords.rail" className="contents"><AutomationRail entries={railEntries} /></div>}
        <div className="flex min-w-0 flex-1 flex-col">
          <div data-tuck="" className="border-border bg-card flex shrink-0 items-center gap-2 border-b px-4 py-2">
            <div className="flex min-w-0 flex-1 items-center gap-2 overflow-x-auto [scrollbar-width:none]">
              {!empty && (
                <>
                  <div className="relative w-44 shrink-0 sm:w-60">
                    <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                    <Input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t('search')} aria-label={t('search')}
                      className="border-border h-8 rounded-lg bg-muted! pl-8 text-[13px] shadow-none focus-visible:border-primary/50" />
                  </div>
                  {/* Phones and tablets: the rail's choices as pills. */}
                  <div className="flex shrink-0 items-center gap-1 xl:hidden">
                    {channels.length > 1 && (['all', ...channels] as const).map((value) => (
                      <Chip key={value} active={!clashOnly && channelFilter === value} onClick={() => pick(value)}
                        label={value === 'all' ? t('allChannels') : tChannel(value)} />
                    ))}
                    {clashCount > 0 && (
                      <Chip active={clashOnly} onClick={() => (clashOnly ? pick('all') : pick('clashes'))} warn label={t('clashFilter', { count: clashCount })} />
                    )}
                  </div>
                </>
              )}
            </div>
            <span className={cn('contents', headerActions && 'lg:hidden')}>{newButton('sr-only sm:not-sr-only')}</span>
          </div>
          {headerActions && createPortal(newButton('sr-only xl:not-sr-only'), headerActions)}

          <div className="slim-scroll min-h-0 flex-1 overflow-y-auto">
            {tools && <KeywordRepliesCard tools={tools} />}
            {toolsFailed && <InlineError message={tManage('keywords.loadError')} onRetry={retryTools} className="border-border border-b py-4" />}
            {empty ? (
              <div className="p-4 sm:p-6">
                <EmptyState icon={Type} title={t('emptyTitle')} body={t('emptyBody')}
                  action={canCreate ? <Button onClick={() => setAdding(true)}><Plus className="h-4 w-4" />{t('new')}</Button> : undefined} />
              </div>
            ) : visible.length === 0 ? (
              <div className="p-4 sm:p-6"><EmptyState icon={Search} title={t('noMatches')} /></div>
            ) : (
              <div>
                <div className={cn('border-border bg-background/90 sticky top-0 z-10 hidden gap-3.5 border-b px-4 py-2 text-xs font-medium text-muted-foreground backdrop-blur lg:grid', ROW_GRID)}>
                  <span>{t('columns.keyword')}</span>
                  <span>{t('columns.match')}</span>
                  <span>{t('columns.where')}</span>
                  <span>{t('columns.starts')}</span>
                  <span>{t('columns.status')}</span>
                  <span className="sr-only">{t('columns.open')}</span>
                </div>
                <ul className="space-y-px px-2 py-1.5">
                  {visible.map((row) => (
                    <li key={row.key}>
                      <button type="button" onClick={() => open(row)}
                        className={cn('grid w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3.5 gap-y-0.5 rounded-xl px-2 py-2.5 text-left transition-colors duration-150 hover:bg-muted/60 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary', ROW_GRID)}>
                        <span className="col-start-1 row-start-1 flex min-w-0 items-center gap-3 lg:col-start-auto lg:row-start-auto">
                          <span className="relative inline-flex size-9 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary" aria-hidden>
                            {(() => { const Icon = MATCH_ICON[row.match] ?? TextSearch; return <Icon className="size-4" />; })()}
                            <ChannelGlyph channel={row.channel} className="ring-background absolute -right-1 -bottom-1 ring-2" />
                          </span>
                          <span className="flex min-w-0 flex-col gap-0.5">
                            <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                              <span className="max-w-full truncate rounded-md bg-muted px-2 py-0.5 font-mono text-[13px] font-semibold text-foreground">{row.keyword}</span>
                              {row.clashes.length > 0 && (
                                <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] font-semibold text-amber-700 dark:text-amber-400"
                                  title={tools ? tManage('order.sameWordHint', { names: row.clashes.map((c) => c.name).join(', ') }) : t('clashHint', { names: row.clashes.map((c) => c.name).join(', ') })}>
                                  <AlertTriangle className="h-3 w-3" aria-hidden />
                                  {/* Tablet-wide tables keep the word whole: the badge shows its icon, the words stay for readers. */}
                                  <span className="lg:max-xl:sr-only">{tools ? tManage('order.sameWord', { count: row.clashes.length }) : t('clash', { count: row.clashes.length })}</span>
                                </span>
                              )}
                            </span>
                            <span className="truncate text-[13px] text-muted-foreground lg:hidden">
                              {t(`match.${row.match}`)} · {t(`place.${row.place}`)} · {row.item.name}{row.item.kind === 'rule' && <> · {t('rulePill')}</>}
                            </span>
                          </span>
                        </span>
                        <span className="hidden text-[13px] text-muted-foreground lg:block">{t(`match.${row.match}`)}</span>
                        <span className="hidden text-[13px] text-muted-foreground lg:block">{t(`place.${row.place}`)}</span>
                        <span className="hidden min-w-0 items-center gap-1.5 overflow-hidden text-[13px] text-foreground lg:flex">
                          {/* min-w-0 on the name so a long one truncates inside the column. */}
                          <span className="min-w-0 truncate">{row.item.name}</span>
                          {/* A rule gets a small pill, not a "(rule)" suffix. */}
                          {row.item.kind === 'rule' && <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground">{t('rulePill')}</span>}
                        </span>
                        <span className="hidden lg:block">
                          <span className={cn('inline-flex rounded-full px-2 py-0.5 text-[11px] font-semibold',
                            row.live ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-400' : 'bg-muted text-muted-foreground')}>
                            {row.live ? t('live') : t('off')}
                          </span>
                        </span>
                        <ChevronRight className="col-start-2 row-start-1 h-4 w-4 justify-self-end text-muted-foreground lg:col-start-auto lg:row-start-auto" aria-hidden />
                      </button>
                      {admin && row.item.flow && sure.has(row.item.id) && row.clashes.some((other) => other.flow && sure.has(other.id)) && (
                        <Button variant="link" className="ms-12 min-h-11 px-2 text-[13px] sm:min-h-8" aria-label={`${tManage('order.title')}: ${row.keyword}`}
                          onClick={() => setOrdering({ channel: row.channel, kind: PLACE_KIND[row.place] })}>{tManage('order.title')}</Button>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </div>
      </div>

      <FlowOrderDialog request={ordering} onClose={() => setOrdering(null)} />
      <NewKeywordDialog open={adding && canCreate} channels={channels} onOpenChange={setAdding}
        onCreated={(id, channel) => router.push(channelPath(channel, 'flows', id))} />
    </div>
  );
}

/** A filter pill, outlined like Automations' (phones and tablets; the rail has these on desktop). */
function Chip({ active, onClick, label, warn = false }: { active: boolean; onClick: () => void; label: string; warn?: boolean }) {
  return (
    <button type="button" aria-pressed={active} onClick={onClick}
      className={cn('inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border px-2.5 text-[13px] font-medium transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-primary',
        active ? 'border-transparent bg-primary/10 font-semibold text-primary hover:bg-primary/15' : 'border-border text-foreground hover:bg-muted')}>
      {warn && <AlertTriangle className="h-3.5 w-3.5 text-amber-600" aria-hidden />}
      {label}
    </button>
  );
}

/** "Add keyword": the word, how it matches and the channel; makes a flow that starts on it. */
function NewKeywordDialog({ open, channels, onOpenChange, onCreated }: {
  open: boolean;
  channels: Channel[];
  onOpenChange: (open: boolean) => void;
  onCreated: (flowId: string, channel: Channel) => void;
}) {
  const t = useTranslations('AutomationKeywords');
  const tChannel = useTranslations('Inbox.channel');
  const [keyword, setKeyword] = useState('');
  const [match, setMatch] = useState<MatchChoice>('contains');
  const [channel, setChannel] = useState<Channel>(channels[0]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);

  const create = async () => {
    const word = keyword.trim();
    if (!word) { setError(true); return; }
    setBusy(true);
    try {
      const res = await authFetch('/api/flows', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: word, trigger_type: 'keyword', trigger_config: { keywords: [word], match_type: match }, channel_scope: channel }),
      });
      const json = (await res.json().catch(() => ({}))) as { flow?: { id: string }; error?: string };
      if (!res.ok || !json.flow) throw new Error(json.error ?? t('createError'));
      onOpenChange(false);
      onCreated(json.flow.id, channel);
    } catch (err) {
      toast.error(err instanceof Error && err.message ? err.message : t('createError'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="bg-popover text-popover-foreground sm:max-w-md">
        <form className="flex flex-col gap-5" onSubmit={(e) => { e.preventDefault(); void create(); }}>
          <DialogHeader>
            <DialogTitle>{t('newTitle')}</DialogTitle>
            <DialogDescription className="text-muted-foreground">{t('newDesc')}</DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-1.5">
            <label htmlFor="new-keyword" className="text-[13px] font-semibold text-foreground">{t('columns.keyword')}</label>
            <Input id="new-keyword" value={keyword} maxLength={100} autoFocus placeholder={t('keywordPlaceholder')}
              aria-invalid={error || undefined} onChange={(e) => { setKeyword(e.target.value); setError(false); }}
              className="rounded-xl border-transparent bg-muted shadow-none" />
            {error && <p className="text-xs text-destructive">{t('keywordRequired')}</p>}
          </div>
          <div className="flex flex-col gap-1.5">
            <span id="new-keyword-match" className="text-[13px] font-semibold text-foreground">{t('columns.match')}</span>
            <div role="radiogroup" aria-labelledby="new-keyword-match" className="grid grid-cols-2 gap-1 rounded-xl bg-muted/50 p-1">
              {MATCH_CHOICES.map((m) => (
                <button key={m} type="button" role="radio" aria-checked={match === m} onClick={() => setMatch(m)}
                  className={cn('flex min-h-9 min-w-0 items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-left text-[13px] transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-primary',
                    match === m ? 'bg-card font-semibold text-foreground shadow-sm' : 'text-muted-foreground hover:bg-card/60 hover:text-foreground')}>
                  <span className="min-w-0 flex-1 leading-tight">{t(`match.${m}`)}</span>
                  {match === m && <Check className="size-3.5 shrink-0 text-primary" aria-hidden />}
                </button>
              ))}
            </div>
          </div>
          {channels.length > 1 && (
            <div className="flex flex-col gap-1.5">
              <span className="text-[13px] font-semibold text-foreground">{t('channel')}</span>
              <div role="radiogroup" aria-label={t('channel')} className="relative inline-flex w-fit gap-0.5 rounded-xl bg-muted p-[3px]">
                <SlidingPill />
                {channels.map((c) => (
                  <button key={c} type="button" role="radio" aria-checked={channel === c} onClick={() => setChannel(c)}
                    className={cn('inline-flex h-[30px] items-center gap-2 rounded-[9px] px-3 text-[13px] font-medium transition-[background-color,color,box-shadow] duration-150 focus-visible:outline-2 focus-visible:outline-primary',
                      channel === c ? 'bg-card text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground')}>
                    <ChannelGlyph channel={c} />{tChannel(c)}
                  </button>
                ))}
              </div>
            </div>
          )}
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)} disabled={busy}>{t('cancel')}</Button>
            <Button type="submit" disabled={busy}>{busy && <Loader2 className="h-4 w-4 animate-spin" />}{t('create')}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
