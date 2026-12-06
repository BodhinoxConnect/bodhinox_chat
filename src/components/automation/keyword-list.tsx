'use client';

/**
 * Automation › Keywords (ManyChat's Keywords tab): every word that starts a flow or a rule, on
 * both channels, in one table. Each row says how the word is matched, where it is listened for
 * (a DM, a comment, a story reply, a Live comment), the channel, the automation it starts and
 * whether that automation is live. A word that starts two live automations on the same channel
 * is flagged, so one message does not set off both. "New keyword" makes a flow that starts on
 * the word and opens it. Reads the same APIs as the Automation list; they enforce role and tenancy.
 */

import { useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { AlertTriangle, ChevronRight, Loader2, Plus, Search, Type } from 'lucide-react';

import { authFetch } from '@/lib/auth/client';
import { channelPath } from '@/lib/channels/routes';
import { cn } from '@/lib/utils';
import type { Channel } from '@/types';
import { useCan } from '@/hooks/use-can';
import { useWorkspaceChannels } from '@/hooks/use-workspace-channels';
import { navChannels } from '@/components/layout/sections';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { EmptyState } from '@/components/ui/empty-state';
import { GatedButton } from '@/components/ui/gated-button';
import { InlineError } from '@/components/ui/inline-error';
import { Input } from '@/components/ui/input';
import { OptionSelect } from '@/components/ui/option-select';
import { PageHeader } from '@/components/ui/page-header';
import { PageLoading } from '@/components/ui/page-loading';
import { automationItems, type FlowRow, type RuleRow } from './automation-items';
import { keywordRows, type KeywordRow } from './keyword-rows';
import { ChannelDotMark } from './new-automation-dialog';

type MatchChoice = 'contains' | 'exact' | 'word' | 'starts_with';
const MATCH_CHOICES: readonly MatchChoice[] = ['contains', 'exact', 'word', 'starts_with'];
const ROW_GRID = 'lg:grid-cols-[minmax(0,1.3fr)_minmax(0,0.8fr)_minmax(0,0.9fr)_minmax(0,1.6fr)_minmax(0,0.7fr)_20px]';

export function KeywordList() {
  const t = useTranslations('AutomationKeywords');
  const tChannel = useTranslations('Inbox.channel');
  const tGate = useTranslations('GatedButton');
  const router = useRouter();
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

  return (
    <div className="min-w-0 flex-1">
      <PageHeader
        className="mb-0"
        title={t('title')}
        subtitle={t('subtitle')}
        primaryAction={(
          <GatedButton canAct={canCreate} gateReason={tGate('reasons.createFlows')} onClick={() => setAdding(true)}>
            <Plus className="h-4 w-4" />{t('new')}
          </GatedButton>
        )}
      />

      {rows.length === 0 ? (
        <div className="mt-6">
          <EmptyState icon={Type} title={t('emptyTitle')} body={t('emptyBody')}
            action={canCreate ? <Button onClick={() => setAdding(true)}><Plus className="h-4 w-4" />{t('new')}</Button> : undefined} />
        </div>
      ) : (
        <>
          <div className="mb-3.5 mt-6 flex flex-wrap items-center justify-between gap-3">
            <div className="relative w-full sm:w-[260px]">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t('search')} aria-label={t('search')}
                className="h-9 rounded-xl border-transparent bg-muted pl-9 shadow-none" />
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {channels.length > 1 && (['all', ...channels] as const).map((value) => (
                <Chip key={value} active={channelFilter === value} onClick={() => setChannelFilter(value)}
                  label={value === 'all' ? t('allChannels') : tChannel(value)} />
              ))}
              {clashCount > 0 && (
                <Chip active={clashOnly} onClick={() => setClashOnly((v) => !v)} warn
                  label={t('clashFilter', { count: clashCount })} />
              )}
            </div>
          </div>

          {visible.length === 0 ? (
            <EmptyState icon={Search} title={t('noMatches')} />
          ) : (
            <div className="overflow-hidden rounded-2xl border border-border/60 bg-card">
              <div className={cn('hidden gap-3.5 bg-muted px-4 py-2.5 text-xs font-semibold text-muted-foreground lg:grid', ROW_GRID)}>
                <span>{t('columns.keyword')}</span>
                <span>{t('columns.match')}</span>
                <span>{t('columns.where')}</span>
                <span>{t('columns.starts')}</span>
                <span>{t('columns.status')}</span>
                <span className="sr-only">{t('columns.open')}</span>
              </div>
              <ul className="divide-y divide-border/60">
                {visible.map((row) => (
                  <li key={row.key}>
                    <button type="button" onClick={() => open(row)}
                      className={cn('grid w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3.5 gap-y-1 px-4 py-3 text-left transition-colors duration-150 hover:bg-muted/50 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary', ROW_GRID)}>
                      <span className="col-start-1 row-start-1 flex min-w-0 items-center gap-2 lg:col-start-auto lg:row-start-auto">
                        <span className="truncate rounded-md bg-muted px-2 py-0.5 font-mono text-[13px] font-semibold text-foreground">{row.keyword}</span>
                        {row.clashes.length > 0 && (
                          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] font-semibold text-amber-700 dark:text-amber-400"
                            title={t('clashHint', { names: row.clashes.map((c) => c.name).join(', ') })}>
                            <AlertTriangle className="h-3 w-3" aria-hidden />{t('clash', { count: row.clashes.length })}
                          </span>
                        )}
                      </span>
                      <span className="hidden text-[13px] text-muted-foreground lg:block">{t(`match.${row.match}`)}</span>
                      <span className="hidden items-center gap-1.5 text-[13px] text-muted-foreground lg:flex">
                        <ChannelDotMark channel={row.channel} />{t(`place.${row.place}`)}
                      </span>
                      <span className="col-span-2 col-start-1 row-start-2 min-w-0 truncate text-[13px] text-foreground lg:col-span-1 lg:col-start-auto lg:row-start-auto">
                        <span className="text-muted-foreground lg:hidden">{t(`match.${row.match}`)} · {t(`place.${row.place}`)} · </span>
                        {t(row.item.kind === 'rule' ? 'startsRule' : 'startsFlow', { name: row.item.name })}
                      </span>
                      <span className="hidden lg:block">
                        <span className={cn('inline-flex rounded-full px-2 py-0.5 text-[11px] font-semibold',
                          row.live ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-400' : 'bg-muted text-muted-foreground')}>
                          {row.live ? t('live') : t('off')}
                        </span>
                      </span>
                      <ChevronRight className="col-start-2 row-start-1 h-4 w-4 justify-self-end text-muted-foreground lg:col-start-auto lg:row-start-auto" aria-hidden />
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}

      <NewKeywordDialog open={adding && canCreate} channels={channels} onOpenChange={setAdding}
        onCreated={(id, channel) => router.push(channelPath(channel, 'flows', id))} />
    </div>
  );
}

function Chip({ active, onClick, label, warn = false }: { active: boolean; onClick: () => void; label: string; warn?: boolean }) {
  return (
    <button type="button" aria-pressed={active} onClick={onClick}
      className={cn('inline-flex h-8 items-center gap-1.5 whitespace-nowrap rounded-full border px-3 text-[13px] transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-primary',
        active ? 'border-transparent bg-primary/10 font-semibold text-primary' : 'border-border bg-card text-muted-foreground hover:bg-muted hover:text-foreground')}>
      {warn && <AlertTriangle className="h-3.5 w-3.5 text-amber-600" aria-hidden />}
      {label}
    </button>
  );
}

/** "New keyword": the word, how it matches and the channel; makes a flow that starts on it. */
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
            <span className="text-[13px] font-semibold text-foreground">{t('columns.match')}</span>
            <OptionSelect aria-label={t('columns.match')} value={match} onValueChange={(v) => setMatch(v as MatchChoice)}
              options={MATCH_CHOICES.map((m) => ({ value: m, label: t(`match.${m}`) }))} />
          </div>
          {channels.length > 1 && (
            <div className="flex flex-col gap-1.5">
              <span className="text-[13px] font-semibold text-foreground">{t('channel')}</span>
              <div className="flex gap-1.5">
                {channels.map((c) => (
                  <Chip key={c} active={channel === c} onClick={() => setChannel(c)} label={tChannel(c)} />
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
