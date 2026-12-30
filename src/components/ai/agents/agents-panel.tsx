'use client';

// AI page, Agents tab: Khaga with the main switch, then every AI agent as a
// card (agent-card.tsx; a press opens the editor) with a menu (edit,
// duplicate, move, delete), All/On/Off filters and search once the team is
// big, the editor dialog and the docked test chat. Admins change agents; agents and above
// test them; everyone sees the list (GET /api/ai/agents).

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslations } from 'next-intl';
import { ArrowDown, ArrowUp, Copy, MoreHorizontal, Pencil, Plus, Search, Trash2 } from 'lucide-react';
import { AiSparkles } from '@/components/ui/ai-sparkles';
import { toast } from 'sonner';
import { authFetch } from '@/lib/auth/client';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { EmptyState } from '@/components/ui/empty-state';
import { InfoHint } from '@/components/ui/info-hint';
import { InlineError } from '@/components/ui/inline-error';
import { PageLoading } from '@/components/ui/page-loading';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { useMatchMedia } from '@/hooks/use-match-media';
import { cn } from '@/lib/utils';
import { AgentCard } from './agent-card';
import { AgentDialog } from './agent-dialog';
import { AgentTestPanel } from './agent-test-panel';
import { KhagaStage, type AskPhase } from '@/components/ai/alive/khaga-stage';
import { AiMasterSwitch } from '@/components/ai/channels/ai-master-switch';
import { useAiChannels } from '@/components/ai/channels/where-ai-answers';
import { filterAgents, type AgentFilter, type AgentView, type VoiceNotes } from './agent-view';

export function AgentsPanel({ canEdit, canTest, newRequest, onOpenSetup, onOpenChannels }: {
  /** Admins: create, edit, switch, duplicate, reorder and delete. */
  canEdit: boolean;
  /** Agents and above: open the test chat. */
  canTest: boolean;
  /** A new object each time the page header's "New agent" button is pressed. */
  newRequest: object | null;
  /** Opens Settings › AI setup (master switch line when no provider is saved). */
  onOpenSetup?: () => void;
  /** Opens Settings › AI channels (Khaga's "Choose an agent"). */
  onOpenChannels?: () => void;
}) {
  const t = useTranslations('AiStudio');
  const [agents, setAgents] = useState<AgentView[] | null>(null);
  const [failed, setFailed] = useState(false);
  // The hand-over message and "hand the chat to" can be set (the deployment's switch).
  const [fallbackAvailable, setFallbackAvailable] = useState(false);
  const [voiceNotes, setVoiceNotes] = useState<VoiceNotes | null>(null);
  const [richReplies, setRichReplies] = useState(false);
  const [selling, setSelling] = useState(false);
  // v1.5-g: "Payment links up to" and the follow-up, with the store currency; null while the deployment does not offer them.
  const [orderTaking, setOrderTaking] = useState<{ currency: string | null } | null>(null);
  const [webchatAvailable, setWebchatAvailable] = useState(false);
  const [messengerAvailable, setMessengerAvailable] = useState(false);
  const [filter, setFilter] = useState<AgentFilter>('all');
  const [query, setQuery] = useState('');
  const [editing, setEditing] = useState<{ agent: AgentView | null; key: string } | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  // A question asked on the stage (a new object per question), and what the test chat is doing with it.
  const [asked, setAsked] = useState<{ text: string } | null>(null);
  const [phase, setPhase] = useState<AskPhase>(null);
  const [deleting, setDeleting] = useState<AgentView | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  // Where the AI answers: the master switch line and the per-channel counts on each row.
  const channels = useAiChannels();

  const load = useCallback(async () => {
    setFailed(false);
    try {
      const res = await authFetch('/api/ai/agents', { cache: 'no-store' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error();
      setAgents(data.agents ?? []);
      setFallbackAvailable(data.fallback_available === true);
      setVoiceNotes(data.voice_notes === 'ready' || data.voice_notes === 'transcripts_off' ? data.voice_notes : null);
      setRichReplies(data.rich_replies_available === true);
      setSelling(data.selling_available === true);
      setWebchatAvailable(data.webchat_available === true);
      setMessengerAvailable(data.messenger_available === true);
      setOrderTaking(data.order_taking_available === true ? { currency: typeof data.store_currency === 'string' ? data.store_currency : null } : null);
    } catch {
      setFailed(true);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  // The header button opens a new agent, once per press.
  const [seenRequest, setSeenRequest] = useState<object | null>(null);
  if (newRequest && seenRequest !== newRequest) {
    setSeenRequest(newRequest);
    if (canEdit) setEditing({ agent: null, key: 'new' });
  }

  const openTest = (id: string, text?: string) => { setPhase(null); setAsked(text ? { text } : null); setTestingId(id); };
  const closeTest = useCallback(() => { setTestingId(null); setAsked(null); setPhase(null); }, []);

  const roleLabel = useCallback((role: AgentView['role']) => t(`agents.roles.${role}`), [t]);
  const list = useMemo(() => filterAgents(agents ?? [], filter, query, roleLabel), [agents, filter, query, roleLabel]);
  const onCount = (agents ?? []).filter((a) => a.enabled).length;
  // Room for the test chat beside the cards, its whole phone on screen below the page's title and tabs.
  const docked = useMatchMedia('(min-width: 1280px) and (min-height: 860px)');
  const testing = agents?.find((a) => a.id === testingId) ?? null;

  const patch = async (agent: AgentView, body: Record<string, unknown>, success?: string) => {
    setPending(agent.id);
    try {
      const res = await authFetch(`/api/ai/agents/${agent.id}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { toast.error(data.error ?? t('agents.toasts.failed')); return; }
      if (body.move) await load();
      else setAgents((all) => (all ?? []).map((a) => (a.id === agent.id ? { ...data.agent, stats: a.stats } : a)));
      // Who answers where may have changed: Khaga and the counts read it again.
      if ('enabled' in body) void channels.load();
      if (success) toast.success(success);
    } catch {
      toast.error(t('agents.toasts.failed'));
    } finally {
      setPending(null);
    }
  };

  const duplicate = async (agent: AgentView) => {
    setPending(agent.id);
    try {
      const res = await authFetch(`/api/ai/agents/${agent.id}/duplicate`, { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { toast.error(data.error ?? t('agents.toasts.failed')); return; }
      setFilter('all');
      await load();
      toast.success(t('agents.toasts.duplicated', { name: data.agent.name }));
    } catch {
      toast.error(t('agents.toasts.failed'));
    } finally {
      setPending(null);
    }
  };

  const remove = async (agent: AgentView) => {
    setPending(agent.id);
    try {
      const res = await authFetch(`/api/ai/agents/${agent.id}`, { method: 'DELETE' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { toast.error(data.error ?? t('agents.toasts.failed')); return; }
      setAgents((all) => (all ?? []).filter((a) => a.id !== agent.id));
      if (testingId === agent.id) closeTest();
      void channels.load();
      setDeleting(null);
      toast.success(t('agents.toasts.deleted'));
    } catch {
      toast.error(t('agents.toasts.failed'));
    } finally {
      setPending(null);
    }
  };

  const hoursText = (a: AgentView) => a.hours.mode === 'always' ? t('agents.hoursAlways')
    : t(a.hours.mode === 'during' ? 'agents.hoursDuring' : 'agents.hoursOutside', { from: a.hours.from ?? '', to: a.hours.to ?? '' });

  if (failed) {
    return (
      <InlineError message={t('agents.toasts.loadFailed')} onRetry={() => void load()} />
    );
  }
  if (!agents) return <PageLoading rows={3} />;

  const filters: [AgentFilter, string, number][] = [
    ['all', t('agents.filterAll'), agents.length], ['on', t('agents.filterOn'), onCount], ['off', t('agents.filterOff'), agents.length - onCount],
  ];
  const ids = agents.map((a) => a.id);
  // With the main switch off nobody answers, so every small Khaga sleeps too.
  const paused = !!channels.view && !(channels.view.ai_active && channels.view.configured && channels.view.plan_ai);

  return (
    <div className={cn('min-w-0', testing && docked && 'grid grid-cols-[minmax(0,1fr)_364px] items-start gap-4')}>
      <div className="min-w-0 space-y-4">
        <KhagaStage agents={agents} view={channels.view} phase={phase} canEdit={canEdit} canTest={canTest}
          onViewChange={channels.update} onOpenSetup={onOpenSetup} onOpenChannels={onOpenChannels}
          onAsk={canTest ? (agent, text) => openTest(agent.id, text) : undefined}>
          {channels.view && <AiMasterSwitch view={channels.view} onChange={channels.update} onOpenSetup={onOpenSetup} />}
        </KhagaStage>
        <div className="flex items-center gap-2 px-1 pt-4">
          <h2 className="text-[22px] leading-tight font-semibold tracking-tight">{t('agents.title')}</h2>
          {agents.length > 1 && <InfoHint text={t('agents.orderHint')} />}
        </div>
        {/* A small team is all on screen: filters and search come with a bigger one. */}
        {agents.length > 6 && <div className="flex flex-wrap items-center justify-between gap-3">
          <SegmentedControl
            aria-label={t('agents.filterLabel')}
            value={filter}
            onValueChange={setFilter}
            options={filters.map(([id, label, n]) => ({ value: id, label, count: n }))}
          />
          <label className="relative flex min-h-11 w-full min-w-0 items-center sm:w-64">
            <Search className="pointer-events-none absolute left-3 size-4 text-muted-foreground" aria-hidden />
            <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t('agents.search')} aria-label={t('agents.search')}
              className="h-11 w-full rounded-full border border-border bg-card pr-3 pl-9 sm:h-9 text-sm outline-none transition-colors duration-150 placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30" />
          </label>
        </div>}

        {agents.length === 0 ? (
          <EmptyState
            icon={AiSparkles}
            title={t('agents.emptyTitle')}
            body={t('agents.emptyBody')}
            action={canEdit ? <Button type="button" variant="outline" onClick={() => setEditing({ agent: null, key: 'new' })}><Plus aria-hidden />{t('agents.createFirst')}</Button> : undefined}
          />
        ) : list.length === 0 ? (
          <EmptyState
            icon={Search}
            title={t('agents.noMatchTitle')}
            body={t('agents.noMatchBody')}
            action={<Button type="button" variant="outline" onClick={() => { setFilter('all'); setQuery(''); }}>{t('agents.clearFilters')}</Button>}
          />
        ) : (
          <div className="@container">
            <ul data-support-area="khaga-ai.agents.list" className="grid grid-cols-1 gap-3 @xl:grid-cols-2 @4xl:grid-cols-3">
              {list.map((a) => {
                const index = ids.indexOf(a.id);
                const editable = canEdit && !a.synthetic;
                return (
                  <AgentCard key={a.id} agent={a} order={index} view={channels.view} hours={hoursText(a)} testing={testingId === a.id}
                    mood={testingId === a.id && phase === 'thinking' ? 'thinking' : a.enabled && !paused ? 'idle' : 'asleep'}
                    switchDisabled={!canEdit || !!a.synthetic || pending === a.id}
                    onEdit={editable ? () => setEditing({ agent: a, key: a.id }) : undefined}
                    onTest={canTest ? () => openTest(a.id) : undefined}
                    onToggle={(v) => void patch(a, { enabled: v }, t(v ? 'agents.toasts.on' : 'agents.toasts.off', { name: a.name }))}
                    menu={editable && (
                  <DropdownMenu>
                    <DropdownMenuTrigger aria-label={t('agents.more', { name: a.name })}
                      className="inline-flex size-11 items-center justify-center rounded-full text-muted-foreground sm:size-9 transition-colors duration-150 hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 data-[popup-open]:bg-muted">
                      <MoreHorizontal className="size-4" aria-hidden />
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="min-w-44">
                      <DropdownMenuItem onClick={() => setEditing({ agent: a, key: a.id })}><Pencil className="size-4" />{t('agents.edit')}</DropdownMenuItem>
                      <DropdownMenuItem onClick={() => void duplicate(a)}><Copy className="size-4" />{t('agents.duplicate')}</DropdownMenuItem>
                      <DropdownMenuItem disabled={index <= 0} onClick={() => void patch(a, { move: 'up' }, t('agents.toasts.moved'))}><ArrowUp className="size-4" />{t('agents.moveUp')}</DropdownMenuItem>
                      <DropdownMenuItem disabled={index >= ids.length - 1} onClick={() => void patch(a, { move: 'down' }, t('agents.toasts.moved'))}><ArrowDown className="size-4" />{t('agents.moveDown')}</DropdownMenuItem>
                      {!a.is_default && (
                        <>
                          <DropdownMenuSeparator />
                          <DropdownMenuItem variant="destructive" onClick={() => setDeleting(a)}><Trash2 className="size-4" />{t('agents.delete')}</DropdownMenuItem>
                        </>
                      )}
                    </DropdownMenuContent>
                  </DropdownMenu>
                    )} />
                );
              })}
            </ul>
          </div>
        )}
        {!canEdit && <p className="text-xs text-muted-foreground">{t('agents.readOnly')}</p>}
      </div>

      {testing && <AgentTestPanel key={testing.id} agent={testing} docked={docked} asked={asked} onPhase={setPhase} onClose={closeTest} />}

      {editing && (
        <AgentDialog key={editing.key} open agent={editing.agent} takenNames={agents.map((a) => a.name)} fallbackAvailable={fallbackAvailable} voiceNotes={voiceNotes} richRepliesAvailable={richReplies} sellingAvailable={selling} orderTaking={orderTaking} webchatAvailable={webchatAvailable}
          messengerAvailable={messengerAvailable} onInstructions={(instructions) => setAgents((all) => (all ?? []).map((a) => (a.id === editing.key ? { ...a, instructions } : a)))}
          onChannelsChange={channels.update} onOpenSetup={onOpenSetup}
          onOpenChange={(open) => { if (!open) setEditing(null); }}
          onSaved={(agent, created) => {
            void channels.load();
            if (created) { setFilter('all'); setQuery(''); void load(); toast.success(t('agents.toasts.created')); }
            else { setAgents((all) => (all ?? []).map((a) => (a.id === agent.id ? agent : a))); toast.success(t('agents.toasts.saved')); }
          }} />
      )}

      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(open) => { if (!open) setDeleting(null); }}
        title={t('agents.deleteTitle', { name: deleting?.name ?? '' })}
        body={deleting?.enabled ? t('agents.deleteOn') : t('agents.deleteOff')}
        cancelLabel={t('common.cancel')}
        confirmLabel={t('agents.deleteConfirm')}
        destructive
        onConfirm={async () => { if (deleting) await remove(deleting); }}
      />
    </div>
  );
}
