'use client';

// "Where the AI answers": every WhatsApp number and Instagram account with its
// switch and, on AI → Channels, the agent that answers there. The agent editor
// shows the same list for one agent ("Where this agent answers"). One source:
// GET /api/ai/channels; writes go to PATCH /api/ai/channels (Channels) or
// PUT /api/ai/agents/:id/accounts (editor). Admins change it; members read.

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { authFetch } from '@/lib/auth/client';
import { Button } from '@/components/ui/button';
import { GroupedList, GroupedListRow } from '@/components/ui/grouped-list';
import { InlineError } from '@/components/ui/inline-error';
import { OptionSelect } from '@/components/ui/option-select';
import { PageLoading } from '@/components/ui/page-loading';
import { Switch } from '@/components/ui/switch';
import {
  accountState, accountStateText, agentCovers, BINDING_CHANNELS, coveringAgents, switchesBlocked,
  type AiChannelsView, type BindingChannel, type ChannelAccountView,
} from '@/lib/ai/agent-accounts-view';

const SETTINGS_TAB: Record<BindingChannel, string> = { whatsapp: '/settings?tab=whatsapp', instagram: '/settings?tab=instagram' };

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

export function WhereAiAnswers({ agentId, onChange, onOpenSetup }: {
  /** Set inside the agent editor: the switches are this agent's. Unset: the whole workspace (Channels tab). */
  agentId?: string;
  onChange?: (view: AiChannelsView) => void;
  /** Opens AI → Setup (the "Not set up" action). */
  onOpenSetup?: () => void;
}) {
  const t = useTranslations('AiStudio.where');
  const { view, failed, load, update } = useAiChannels(onChange);
  const [pending, setPending] = useState<string | null>(null);
  // v1.5-i: the workspace's website chat AI switch (Channels tab only).
  const saveWebchat = async (on: boolean) => {
    setPending('webchat');
    try {
      const res = await authFetch('/api/ai/channels', {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ webchat_ai: on }),
      });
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

  if (failed) return <InlineError message={t('loadFailed')} onRetry={() => void load()} />;
  if (!view) return <PageLoading rows={3} />;
  return (
    <WhereAiAnswersList view={view} agentId={agentId} pending={pending} onOpenSetup={onOpenSetup}
      onWebchat={agentId ? undefined : saveWebchat}
      onSave={async (account, value) => {
        setPending(account.id);
        try {
          const res = agentId
            ? await authFetch(`/api/ai/agents/${agentId}/accounts`, {
              method: 'PUT', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ channel: account.channel, account_id: account.id, on: value !== null }),
            })
            : await authFetch('/api/ai/channels', {
              method: 'PATCH', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ channel: account.channel, account_id: account.id, agent_id: value }),
            });
          const data = await res.json().catch(() => ({}));
          if (!res.ok || !data.view) { toast.error(data.error ?? t('failed')); return; }
          update(data.view);
          toast.success(t('saved'));
        } catch {
          toast.error(t('failed'));
        } finally {
          setPending(null);
        }
      }} />
  );
}

/**
 * The list itself (pure render, unit-tested). `onSave(account, agentId | null)`:
 * in the editor a non-null value means "this agent on"; on Channels it is the
 * agent that alone answers there, null switches the AI off for the account.
 */
export function WhereAiAnswersList({ view, agentId, pending = null, onSave, onOpenSetup, onWebchat }: {
  view: AiChannelsView;
  agentId?: string;
  pending?: string | null;
  onSave: (account: ChannelAccountView, agentId: string | null) => void | Promise<void>;
  onOpenSetup?: () => void;
  /** v1.5-i: the website chat AI switch; its card shows only on the Channels tab and while it is available. */
  onWebchat?: (on: boolean) => void | Promise<void>;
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
    const disabled = blocked !== null || disconnected || igBlocked || pending === account.id || (!agent && realAgents.length === 0);
    const covering = coveringAgents(view, account);
    let checked: boolean;
    let status: string;
    if (agent) {
      checked = agentCovers(view, agent, account);
      const other = covering.find((a) => a.id !== agent.id && a.enabled);
      status = disconnected ? t('state.disconnected')
        : checked ? t(agent.enabled ? 'state.agentOn' : 'state.agentOnButOff')
          : other ? t('state.agentOffElse', { agent: other.name }) : t('state.agentOff');
    } else {
      checked = covering.length > 0;
      const text = accountStateText(state);
      status = t(`state.${text.key}`, text.values);
    }
    const chosen = covering[0]?.id ?? realAgents.find((a) => a.is_default)?.id ?? realAgents[0]?.id ?? '';
    const subtitle = (
      <>
        {account.detail && <span className="block truncate">{account.detail}</span>}
        <span className="block truncate" data-testid="ai-account-status">{status}</span>
        {account.channel === 'instagram' && account.needs_page && !disconnected && (
          <span className="block whitespace-normal">
            {t('needsPage')}{' '}
            <Link className="font-medium text-primary underline-offset-2 hover:underline" href={SETTINGS_TAB.instagram}>{t('needsPageLink')}</Link>
          </span>
        )}
      </>
    );
    return (
      <GroupedListRow key={account.id} title={account.name} subtitle={subtitle}
        trailing={(
          <span className="flex items-center gap-2">
            {!agent && checked && agentOptions.length > 1 && (
              <OptionSelect fit size="sm" value={chosen} options={agentOptions} disabled={disabled}
                aria-label={t('pickAgent', { name: account.name })}
                onValueChange={(next) => { if (next && next !== chosen) void onSave(account, next); }} />
            )}
            <Switch checked={checked} disabled={disabled} aria-label={t('toggle', { name: account.name })}
              onCheckedChange={(on: boolean) => void onSave(account, on ? (agent?.id ?? chosen) : null)} />
          </span>
        )} />
    );
  };

  return (
    <div className="space-y-5">
      {blocked && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-group border border-separator bg-grouped-surface px-4 py-3 text-subhead" role="status">
          <span>{t(`blocked.${blocked}`)}</span>
          {blocked === 'not_set_up' && onOpenSetup && <Button type="button" size="sm" variant="outline" onClick={onOpenSetup}>{t('openSetup')}</Button>}
          {blocked === 'plan' && <Link className="text-subhead font-medium text-primary" href="/settings?tab=plan">{t('seePlans')}</Link>}
        </div>
      )}
      {BINDING_CHANNELS.map((channel) => {
        const accounts = view.accounts.filter((a) => a.channel === channel);
        if (channel === 'instagram' && !view.instagram_available && accounts.length === 0) {
          return (
            <GroupedList key={channel} header={t(channel)}>
              <GroupedListRow title={t('instagramPlan')} trailing={<Link className="font-medium text-primary" href="/settings?tab=plan">{t('seePlans')}</Link>} />
            </GroupedList>
          );
        }
        return (
          <GroupedList key={channel} header={t(channel)}>
            {accounts.length ? accounts.map(row) : (
              <GroupedListRow title={t(channel === 'whatsapp' ? 'noWhatsapp' : 'noInstagram')}
                trailing={view.can_edit ? <Link className="font-medium text-primary" href={SETTINGS_TAB[channel]}>{t('connect')}</Link> : undefined} />
            )}
          </GroupedList>
        );
      })}
      {!agent && onWebchat && view.webchat?.available && (
        <GroupedList header={t('webchat.title')}>
          <GroupedListRow title={t('webchat.switch')}
            subtitle={(
              <span className="block whitespace-normal">
                {t('webchat.description')}{' '}
                <Link className="font-medium text-primary underline-offset-2 hover:underline" href="/settings?tab=webchat">{t('webchat.settingsLink')}</Link>
              </span>
            )}
            trailing={<Switch checked={view.webchat.on} disabled={!view.can_edit || pending === 'webchat' || (blocked !== null && !view.webchat.on)}
              aria-label={t('webchat.switch')} onCheckedChange={(on: boolean) => void onWebchat(on)} />} />
        </GroupedList>
      )}
      <p className="px-4 text-footnote text-muted-foreground">{t(agent ? 'agentDefaultNote' : 'defaultNote')}</p>
    </div>
  );
}
