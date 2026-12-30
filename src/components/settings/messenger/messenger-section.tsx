'use client';

/**
 * Settings › Channels › Messenger (v2.3-f; shown only while the channel state carries `messenger`). Admins connect
 * Facebook Pages through Facebook's login, check, reconnect and disconnect them; members see the Pages read-only, as on
 * the Instagram page. Without the plan feature a notice links to the plan; connected Pages can still be checked and
 * disconnected. The login comes back with ?messenger=select or ?messenger=error&code=...: read once, then taken out of
 * the address, so a reload or a shared link never repeats it.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Loader2, RefreshCw, RotateCw, Unplug } from 'lucide-react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';

import { ChannelGlyph } from '@/components/inbox/channel-glyph';
import { instagramCall, jsonInit } from '@/components/instagram/comment-rules-editor';
import { Button, buttonVariants } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { InlineError } from '@/components/ui/inline-error';
import { PageLoading } from '@/components/ui/page-loading';
import { forgetMessengerPages } from '@/components/messenger/use-messenger-pages';
import { useCan } from '@/hooks/use-can';
import { useWorkspaceChannels } from '@/hooks/use-workspace-channels';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import type { MessengerPageView } from '@/lib/messenger/connection';
import { cn } from '@/lib/utils';
import { ChannelFlowsCard } from '../flows-card';
import { SettingsPanelHead } from '../settings-panel-head';
import { SETTINGS_ROW_HAIRLINE, SettingsBlock, SettingsGroup, SettingsMoreMenu } from '../settings-row';
import { answerErrorKey, errorKey, type MessengerErrorKey } from './messenger-errors';
import { MessengerPicker } from './messenger-picker';

/** The only address the browser may be sent to for the login. */
export const LOGIN_PREFIX = 'https://www.facebook.com/';
/** The login address of the server's answer; null for any other one. */
export const loginUrl = (answer: { url?: unknown }): string | null =>
  typeof answer.url === 'string' && answer.url.startsWith(LOGIN_PREFIX) ? answer.url : null;
const PLAN_PATH = '/settings?tab=plan';

/** What the login's return address says: choose Pages, or the sentence of what went wrong. */
export function readReturn(params: Pick<URLSearchParams, 'get'>): { select: boolean; error: MessengerErrorKey | null } {
  const outcome = params.get('messenger');
  return { select: outcome === 'select', error: outcome === 'error' ? errorKey(params.get('code')) : null };
}

/** The address without the login's answer. */
export function withoutReturn(params: { toString(): string }): string {
  const next = new URLSearchParams(params.toString());
  next.delete('messenger');
  next.delete('code');
  return `/settings?${next.toString()}`;
}

export function MessengerSection() {
  const t = useTranslations('Settings.messenger');
  const canEdit = useCan('edit-settings');
  /** Any member may open this page; making a flow is the automation area's (POST /api/flows, agents and above). */
  const canMakeFlows = useCan('send-messages', 'automation');
  const confirm = useConfirm();
  const searchParams = useSearchParams();
  const { data: channels, refresh } = useWorkspaceChannels();
  const available = channels?.messenger?.available === true;
  const [back] = useState(() => readReturn(searchParams));
  const [picking, setPicking] = useState(back.select);
  const [pages, setPages] = useState<MessengerPageView[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const starting = useRef(false);

  const load = useCallback(async () => {
    setLoadFailed(false);
    forgetMessengerPages();
    const { ok, json } = await instagramCall('/api/messenger/pages').catch(() => ({ ok: false, json: {} as Record<string, unknown> }));
    if (ok && Array.isArray(json.pages)) setPages(json.pages as MessengerPageView[]);
    else setLoadFailed(true);
  }, []);
  useEffect(() => { void load(); }, [load]);

  useEffect(() => {
    if (searchParams.get('messenger')) window.history.replaceState(null, '', withoutReturn(searchParams));
  }, [searchParams]);

  const login = async () => {
    if (starting.current) return;
    starting.current = true;
    setBusy('login');
    try {
      const { ok, json } = await instagramCall('/api/messenger/start', jsonInit('POST', {}));
      const url = ok ? loginUrl(json) : null;
      if (url) {
        window.location.assign(url); // stays busy until Facebook opens
        return;
      }
      toast.error(t(answerErrorKey(json)));
    } catch {
      toast.error(t('errors.generic'));
    }
    starting.current = false;
    setBusy(null);
  };

  const change = async (page: MessengerPageView, action: 'health' | 'disconnect') => {
    if (action === 'disconnect' && !(await confirm({ title: t('disconnectConfirm', { name: pageLabel(page) }), body: t('disconnectBody'), confirmLabel: t('disconnect'), destructive: true }))) return;
    setBusy(`${action}:${page.id}`);
    try {
      const path = `/api/messenger/pages/${page.id}`;
      const { ok, json } = await (action === 'health' ? instagramCall(`${path}/health`, jsonInit('POST')) : instagramCall(path, jsonInit('DELETE')));
      if (!ok) { toast.error(t(answerErrorKey(json))); return; }
      forgetMessengerPages();
      const next = json.page as MessengerPageView;
      setPages((current) => current?.map((row) => (row.id === next.id ? next : row)) ?? null);
      // A Page that needs something says so in its own row.
      if (action === 'disconnect') toast.success(t('disconnected'));
      else if (next.status === 'active') toast.success(t('checked'));
      else toast.error(t(STATUS_HELP[next.status]));
    } catch {
      toast.error(t('errors.generic'));
    } finally {
      setBusy(null);
    }
  };

  const working = new Set(pages?.filter((page) => page.status === 'active').map((page) => page.pageId));
  return (
    <section data-support-area="settings.messenger">
      <SettingsPanelHead title={t('title')} icon={<ChannelGlyph channel="messenger" className="size-8" />} />
      <div className="space-y-6">
        {canEdit && !available && (
          <SettingsGroup>
            <SettingsBlock className="flex flex-wrap items-center gap-3">
              <p className="text-muted-foreground min-w-0 flex-1 text-sm" data-testid="messenger-plan-locked">{t('planLocked')}</p>
              <Link href={PLAN_PATH} className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'min-h-11 sm:min-h-8')}>{t('upgrade')}</Link>
            </SettingsBlock>
          </SettingsGroup>
        )}
        {back.error && (
          <SettingsGroup><SettingsBlock><p role="alert" className="text-destructive text-sm" data-testid="messenger-login-error">{t(back.error)}</p></SettingsBlock></SettingsGroup>
        )}
        {picking && canEdit && (
          <MessengerPicker connectedIds={working} busy={busy} setBusy={setBusy} onLogin={() => void login()}
            onConnected={(count, done) => {
              if (count) toast.success(t('connected', { count }));
              if (done) setPicking(false);
              void load();
              void refresh();
            }} />
        )}
        <SettingsGroup
          title={t('pagesTitle')}
          footer={canEdit ? t('description') : t('memberReadOnly')}
          action={canEdit ? (
            <Button type="button" size="sm" className="min-h-11 sm:min-h-8" onClick={() => void login()} disabled={!!busy || !available}>
              {busy === 'login' && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
              {busy === 'login' ? t('openingFacebook') : t('connect')}
            </Button>
          ) : undefined}
        >
          {loadFailed && <SettingsBlock><InlineError message={t('loadFailed')} onRetry={() => void load()} /></SettingsBlock>}
          {!pages && !loadFailed && <SettingsBlock><PageLoading rows={2} /></SettingsBlock>}
          {pages?.length === 0 && <SettingsBlock><p className="text-muted-foreground text-sm">{t('empty')}</p></SettingsBlock>}
          {pages?.map((page) => (
            <PageRow key={page.id} page={page} canEdit={canEdit} canConnect={available} busy={busy} onReconnect={() => void login()}
              onCheck={() => void change(page, 'health')} onDisconnect={() => void change(page, 'disconnect')} />
          ))}
        </SettingsGroup>
        {channels?.messenger?.automation && <ChannelFlowsCard channel="messenger" canCreate={available && canMakeFlows} />}
      </div>
    </section>
  );
}

const pageLabel = (page: MessengerPageView) => page.name || page.pageId;
const STATUS = { active: 'statusActive', token_invalid: 'statusTokenInvalid', permission_missing: 'statusPermissionMissing', disconnected: 'statusDisconnected' } as const;
const STATUS_HELP = { token_invalid: 'tokenInvalidHelp', permission_missing: 'permissionMissingHelp', disconnected: 'disconnectedHelp' } as const;

export function PageRow({ page, canEdit, canConnect, busy, onReconnect, onCheck, onDisconnect }: {
  page: MessengerPageView;
  canEdit: boolean;
  /** The plan has Messenger. */
  canConnect: boolean;
  busy: string | null;
  onReconnect: () => void;
  onCheck: () => void;
  onDisconnect: () => void;
}) {
  const t = useTranslations('Settings.messenger');
  const { formatWith } = useWorkspaceTime();
  const { status } = page;
  const off = status === 'disconnected';
  return (
    <div data-testid="messenger-page-row" className={cn(SETTINGS_ROW_HAIRLINE, 'flex min-h-11 flex-wrap items-center gap-3 px-4 py-3')}>
      <div className="min-w-0 flex-[1_1_12rem] space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-foreground min-w-0 text-sm font-medium break-words">{pageLabel(page)}</span>
          <span className={cn('rounded-full border px-2 py-0.5 text-xs', status === 'active' ? 'border-emerald-500/20 text-emerald-700 dark:text-emerald-400'
            : off ? 'border-border text-muted-foreground' : 'border-red-500/20 text-red-700 dark:text-red-400')}>
            {t(STATUS[status])}
          </span>
        </div>
        {status !== 'active' && <p className={cn('text-xs', off ? 'text-muted-foreground' : 'text-destructive')}>{t(STATUS_HELP[status])}</p>}
        <p className="text-muted-foreground text-xs">
          {page.lastWebhookAt ? t('lastMessage', { date: formatWith(page.lastWebhookAt, { dateStyle: 'medium', timeStyle: 'short' }) }) : t('noMessages')}
        </p>
      </div>
      {canEdit && (
        <div className="ms-auto flex items-center gap-1">
          {busy?.endsWith(`:${page.id}`) && <Loader2 className="text-muted-foreground size-4 animate-spin" aria-hidden />}
          {status === 'active' ? (
            <Button type="button" size="sm" variant="ghost" className="min-h-11 sm:min-h-8" onClick={onCheck} disabled={!!busy}>{t('checkNow')}</Button>
          ) : (
            <Button type="button" size="sm" variant="outline" className="min-h-11 sm:min-h-8" onClick={onReconnect} disabled={!!busy || !canConnect}>{t('reconnect')}</Button>
          )}
          <SettingsMoreMenu label={t('pageActions', { name: pageLabel(page) })} actions={[
            { label: t('checkNow'), icon: RefreshCw, hidden: off || status === 'active', disabled: !!busy, onSelect: onCheck },
            { label: t('reconnect'), icon: RotateCw, hidden: status !== 'active', disabled: !!busy || !canConnect, onSelect: onReconnect },
            { label: t('disconnect'), icon: Unplug, destructive: true, hidden: off, disabled: !!busy, onSelect: onDisconnect },
          ]} />
        </div>
      )}
    </div>
  );
}
