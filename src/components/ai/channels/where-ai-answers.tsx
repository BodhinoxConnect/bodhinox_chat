'use client';

// "Where the AI answers": every WhatsApp number, Instagram account and (v2.3-g) Facebook Page with its
// switch and, on AI → Channels, the agent that answers there. The agent editor
// shows the same list for one agent ("Where this agent answers"). One source:
// GET /api/ai/channels; writes go to PATCH /api/ai/channels (Channels) or
// PUT /api/ai/agents/:id/accounts (editor). Admins change it; members read.

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { Globe, TriangleAlert } from 'lucide-react';
import { toast } from 'sonner';
import { authFetch } from '@/lib/auth/client';
import { AppIcon } from '@/components/ai/kit/app-icon';
import { GROUP_SURFACE, ROW_HAIRLINE } from '@/components/ai/kit/page-kit';
import { ChannelBadge } from '@/components/inbox/channel-badge';
import { Button } from '@/components/ui/button';
import { GroupedList } from '@/components/ui/grouped-list';
import { InlineError } from '@/components/ui/inline-error';
import { OptionSelect } from '@/components/ui/option-select';
import { PageLoading } from '@/components/ui/page-loading';
import { Switch } from '@/components/ui/switch';
import {
  accountState, accountStateText, agentCovers, BINDING_CHANNELS, coveringAgents, switchesBlocked,
  type AccountChannel, type AiChannelsView, type ChannelAccountView,
} from '@/lib/ai/agent-accounts-view';
import { cn } from '@/lib/utils';
import { AutomatedNoticeDialog } from '@/components/messenger/automated-notice';
import { addNotice, agentsWithoutNotice, noticeMarker, startsOnMessenger } from './messenger-notice';

const SETTINGS_TAB: Record<AccountChannel, string> = { whatsapp: '/settings?tab=whatsapp', instagram: '/settings?tab=instagram', messenger: '/settings?tab=messenger' };
const EMPTY_TEXT: Record<AccountChannel, string> = { whatsapp: 'noWhatsapp', instagram: 'noInstagram', messenger: 'messenger.none' };
/** A row with a 28px mark at its start; its hairline begins after the mark. */
const ROW = cn(ROW_HAIRLINE, 'flex min-h-11 items-start gap-3 px-4 py-3 not-first:before:start-14');
const ACTION = 'inline-flex min-h-11 items-center text-[13px] font-medium text-primary sm:min-h-8';
/** The channel's own mark, drawn at the size of a list icon. */
const MARK = 'size-7 justify-center rounded-[8px] p-0 [&_svg]:size-4';

/** Loads the view once; `onChange` hears every fresh view (after a save too). */
export function useAiChannels(onChange?: (view: AiChannelsView) => void) {
  const [view, setView] = useState<AiChannelsView | null>(null);
  const [failed, setFailed] = useState(false);
  // A ref, so a parent's inline callback never re-runs the load.
  const listener = useRef(onChange);
  useEffect(() => { listener.current = onChange; }, [onChange]);
  const load = useCallback(async () => {
    setFailed(false);
    try {
      const res = await authFetch('/api/ai/channels', { cache: 'no-store' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.view) throw new Error();
      setView(data.view);
      listener.current?.(data.view);
    } catch {
      setFailed(true);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);
  const update = useCallback((next: AiChannelsView) => { setView(next); listener.current?.(next); }, []);
  return { view, failed, load, update };
}

export function WhereAiAnswers({ agentId, onChange, onOpenSetup, onNoticeAdded }: {
  /** Set inside the agent editor: the switches are this agent's. Unset: the whole workspace (Settings › AI channels). */
  agentId?: string;
  onChange?: (view: AiChannelsView) => void;
  /** Opens Settings › AI setup (the "Not set up" action). */
  onOpenSetup?: () => void;
  /** Agent editor: this line was added to the agent's saved instructions, so its open form takes it over. */
  onNoticeAdded?: (line: string) => void;
}) {
  const t = useTranslations('AiStudio.where');
  const { view, failed, load, update } = useAiChannels(onChange);
  const [pending, setPending] = useState<string | null>(null);
  // v2.3-g: Meta's advice, shown before the AI starts on Messenger; `save` is the change it holds back.
  const [notice, setNotice] = useState<{ agents: Awaited<ReturnType<typeof agentsWithoutNotice>>; save: () => Promise<void> } | null>(null);

  const send = async (key: string, url: string, method: 'PATCH' | 'PUT', body: Record<string, unknown>) => {
    setPending(key);
    try {
      const res = await authFetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.view) { toast.error(data.error ?? t('failed')); return; }
      update(data.view);
      toast.success(t('saved'));
    } catch {
      toast.error(t('failed'));
    } finally {
      setPending(null);
    }
  };

  /** Saves at once, or first shows the advice when these agents start on Messenger without saying what they are. */
  const advise = async (ids: string[], key: string, save: () => Promise<void>) => {
    if (!ids.length) return save();
    setPending(key);
    try {
      const agents = await agentsWithoutNotice(ids, noticeMarker((text) => t('messenger.instruction', { text })));
      if (agents.length) setNotice({ agents, save });
      else await save();
    } catch {
      toast.error(t('failed'));
    } finally {
      setPending(null);
    }
  };
  const addAndSave = async (text: string) => {
    if (!notice) return;
    const line = t('messenger.instruction', { text });
    setPending('notice');
    try {
      await addNotice(notice.agents, line);
    } catch (error) {
      toast.error((error instanceof Error && error.message) || t('failed'));
      setPending(null);
      return;
    }
    setNotice(null);
    onNoticeAdded?.(line);
    await notice.save();
  };

  if (failed) return <InlineError message={t('loadFailed')} onRetry={() => void load()} />;
  if (!view) return <PageLoading rows={3} />;
  return (
    <>
      <WhereAiAnswersList view={view} agentId={agentId} pending={pending} onOpenSetup={onOpenSetup}
        // v1.5-i and v2.3-g: the workspace's website chat and Messenger switches (Channels tab only).
        onWebchat={agentId ? undefined : (on) => send('webchat', '/api/ai/channels', 'PATCH', { webchat_ai: on })}
        onMessenger={agentId ? undefined : (on) => advise(on ? startsOnMessenger(view, { on }) : [], 'messenger',
          () => send('messenger', '/api/ai/channels', 'PATCH', { messenger_ai: on }))}
        onSave={(account, value) => advise(account.channel === 'messenger' && value !== null ? startsOnMessenger(view, { agentId: value }) : [], account.id,
          () => (agentId
            ? send(account.id, `/api/ai/agents/${agentId}/accounts`, 'PUT', { channel: account.channel, account_id: account.id, on: value !== null })
            : send(account.id, '/api/ai/channels', 'PATCH', { channel: account.channel, account_id: account.id, agent_id: value })))} />
      {notice && (
        <AutomatedNoticeDialog open busy={pending !== null} addLabel={t('messenger.noticeAdd')} skipLabel={t('messenger.noticeSkip')}
          hint={t('messenger.noticeHint', { agents: notice.agents.map((a) => a.name).join(', ') })}
          onOpenChange={(open) => { if (!open) setNotice(null); }}
          onAdd={(text) => void addAndSave(text)}
          onSkip={() => { setNotice(null); void notice.save(); }} />
      )}
    </>
  );
}

/**
 * The list itself (pure render, unit-tested). `onSave(account, agentId | null)`:
 * in the editor a non-null value means "this agent on"; on Channels it is the
 * agent that alone answers there, null switches the AI off for the account.
 */
export function WhereAiAnswersList({ view, agentId, pending = null, onSave, onOpenSetup, onWebchat, onMessenger }: {
  view: AiChannelsView;
  agentId?: string;
  pending?: string | null;
  onSave: (account: ChannelAccountView, agentId: string | null) => void | Promise<void>;
  onOpenSetup?: () => void;
  /** v1.5-i: the website chat AI switch; its card shows only on the Channels tab and while it is available. */
  onWebchat?: (on: boolean) => void | Promise<void>;
  /** v2.3-g: the workspace's Messenger AI switch (Channels tab only). */
  onMessenger?: (on: boolean) => void | Promise<void>;
}) {
  const t = useTranslations('AiStudio.where');
  const blocked = switchesBlocked(view);
  const agent = agentId ? view.agents.find((a) => a.id === agentId) ?? null : null;
  // The legacy stand-in has no row yet: nothing can be bound to it until an admin opens the list.
  const realAgents = view.agents.filter((a) => a.id !== 'legacy');
  const agentOptions = realAgents.map((a) => ({ value: a.id, label: a.name }));

  const row = (account: ChannelAccountView) => {
    const state = accountState(view, account);
    const disconnected = account.connection === 'disconnected';
    const igBlocked = account.channel === 'instagram' && !view.instagram_available;
    const noPlan = igBlocked || (account.channel === 'messenger' && !view.messenger?.available);
    const messengerOff = account.channel === 'messenger' && !view.messenger?.on;
    const disabled = blocked !== null || disconnected || noPlan || pending === account.id || (!agent && realAgents.length === 0);
    const covering = coveringAgents(view, account);
    let checked: boolean;
    let status: string;
    if (agent) {
      checked = agentCovers(view, agent, account);
      const other = covering.find((a) => a.id !== agent.id && a.enabled);
      status = disconnected ? t('state.disconnected')
        : noPlan && !igBlocked ? t('state.messengerPlan')
        : checked ? t(!agent.enabled ? 'state.agentOnButOff' : messengerOff ? 'state.messengerOffAgent' : 'state.agentOn')
          : other ? t('state.agentOffElse', { agent: other.name }) : t('state.agentOff');
    } else {
      checked = covering.length > 0;
      const text = accountStateText(state);
      status = t(`state.${text.key}`, text.values);
    }
    const chosen = covering[0]?.id ?? realAgents.find((a) => a.is_default)?.id ?? realAgents[0]?.id ?? '';
    const dot = disconnected || state.kind === 'not_set_up' || state.kind === 'no_agent' ? 'bg-amber-500'
      : state.kind === 'on' && (!agent || (checked && agent.enabled)) ? 'bg-emerald-500' : 'bg-muted-foreground/40';
    return (
      <div key={account.id} className={ROW}>
        <ChannelBadge channel={account.channel} showWhatsApp compact className={MARK} />
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-2">
          <div className="min-w-0 flex-[1_1_10rem] break-words">
            <span className="block text-body">{account.name}</span>
            {account.detail && <span className="block text-footnote text-muted-foreground">{account.detail}</span>}
            <span className="flex items-start gap-1.5 text-footnote text-muted-foreground">
              <span aria-hidden className={cn('mt-[5px] size-2 shrink-0 rounded-full', dot)} />
              <span className="min-w-0" data-testid="ai-account-status">{status}</span>
            </span>
            {account.channel === 'instagram' && account.needs_page && !disconnected && (
              <span className="mt-1 block text-footnote text-muted-foreground">
                {t('needsPage')}{' '}
                <Link className="font-medium text-primary underline-offset-2 hover:underline" href={SETTINGS_TAB.instagram}>{t('needsPageLink')}</Link>
              </span>
            )}
          </div>
          <div className="ms-auto flex min-w-0 max-w-full items-center gap-3">
            {!agent && checked && agentOptions.length > 1 && (
              <OptionSelect fit size="sm" className="min-w-0 max-w-full" value={chosen} options={agentOptions} disabled={disabled}
                aria-label={t('pickAgent', { name: account.name })}
                onValueChange={(next) => { if (next && next !== chosen) void onSave(account, next); }} />
            )}
            <Switch checked={checked} disabled={disabled} aria-label={t('toggle', { name: account.name })}
              onCheckedChange={(on: boolean) => void onSave(account, on ? (agent?.id ?? chosen) : null)} />
          </div>
        </div>
      </div>
    );
  };

  return (
    <div className="space-y-5">
      {blocked && (
        <div className={cn(GROUP_SURFACE, 'flex items-start gap-3 px-4 py-3')} role="status">
          <AppIcon icon={TriangleAlert} tone="orange" />
          <div className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-3 gap-y-2">
            <span className="min-w-0 flex-[1_1_10rem] text-body">{t(`blocked.${blocked}`)}</span>
            {blocked === 'not_set_up' && onOpenSetup && <Button type="button" size="sm" variant="outline" className="ms-auto min-h-11 sm:min-h-8" onClick={onOpenSetup}>{t('openSetup')}</Button>}
            {blocked === 'plan' && <Link className={cn(ACTION, 'ms-auto')} href="/settings?tab=plan">{t('seePlans')}</Link>}
          </div>
        </div>
      )}
      {[...BINDING_CHANNELS, ...(view.messenger ? ['messenger' as const] : [])].map((channel) => {
        const accounts = view.accounts.filter((a) => a.channel === channel);
        if (channel === 'instagram' && !view.instagram_available && accounts.length === 0) {
          return (
            <GroupedList key={channel} header={t(channel)}>
              <EmptyRow channel={channel} text={t('instagramPlan')}
                action={<Link className={ACTION} href="/settings?tab=plan">{t('seePlans')}</Link>} />
            </GroupedList>
          );
        }
        return (
          <GroupedList key={channel} header={t(channel === 'messenger' ? 'messenger.title' : channel)} footer={channel === 'messenger' ? t('messenger.note') : undefined}>
            {channel === 'messenger' && !agent && onMessenger && view.messenger && (
              <div className={ROW}>
                <ChannelBadge channel="messenger" compact className={MARK} />
                <div className="min-w-0 flex-1">
                  <span className="block text-body">{t('messenger.switch')}</span>
                  <span className="block text-footnote text-muted-foreground">{t(view.messenger.available ? 'messenger.description' : 'state.messengerPlan')}</span>
                </div>
                <Switch className="self-center" checked={view.messenger.on} aria-label={t('messenger.switch')} onCheckedChange={(on: boolean) => void onMessenger(on)}
                  disabled={!view.can_edit || pending === 'messenger' || ((blocked !== null || !view.messenger.available) && !view.messenger.on)} />
              </div>
            )}
            {accounts.length ? accounts.map(row) : (
              <EmptyRow channel={channel} text={t(EMPTY_TEXT[channel])}
                action={view.can_edit ? <Link className={ACTION} href={SETTINGS_TAB[channel]}>{t('connect')}</Link> : null} />
            )}
          </GroupedList>
        );
      })}
      {!agent && onWebchat && view.webchat?.available && (
        <GroupedList header={t('webchat.title')}>
          <div className={ROW}>
            <AppIcon icon={Globe} tone="blue" />
            <div className="min-w-0 flex-1">
              <span className="block text-body">{t('webchat.switch')}</span>
              <span className="block text-footnote text-muted-foreground">
                {t('webchat.description')}{' '}
                <Link className="font-medium text-primary underline-offset-2 hover:underline" href="/settings?tab=webchat">{t('webchat.settingsLink')}</Link>
              </span>
            </div>
            <Switch className="self-center" checked={view.webchat.on} disabled={!view.can_edit || pending === 'webchat' || (blocked !== null && !view.webchat.on)}
              aria-label={t('webchat.switch')} onCheckedChange={(on: boolean) => void onWebchat(on)} />
          </div>
        </GroupedList>
      )}
      {/* With Pages in the list it names the channels it is about: a new Page stays off (messenger.note, just above). */}
      <p className="px-4 text-footnote text-muted-foreground">{t(`${view.messenger ? 'messenger.' : ''}${agent ? 'agentDefaultNote' : 'defaultNote'}`)}</p>
    </div>
  );
}

/** A channel with nothing to switch: its mark, one line that says why, and at most one link. */
function EmptyRow({ channel, text, action }: { channel: AccountChannel; text: string; action: React.ReactNode }) {
  return (
    <div className={cn(ROW, 'items-center')}>
      <ChannelBadge channel={channel} showWhatsApp compact className={MARK} />
      <div className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-3">
        <span className="min-w-0 text-body">{text}</span>
        {action}
      </div>
    </div>
  );
}
