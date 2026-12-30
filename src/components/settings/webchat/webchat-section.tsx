'use client';

/**
 * Settings › Channels › Website chat (V1.2, wave 1; shown only while WEBCHAT_ENABLED is on). Admins
 * list, create and open widgets; a widget opens its tabs (widget-tabs.tsx). Everyone else sees the
 * admin-only note (the API is admin-only). Without the web_chat plan feature a notice links to the
 * plan; existing widgets can still be switched off or deleted.
 */
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { ChevronLeft, Loader2, MessagesSquare, Plus } from 'lucide-react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';

import { Badge } from '@/components/ui/badge';
import { Button, buttonVariants } from '@/components/ui/button';
import { GroupedListRow } from '@/components/ui/grouped-list';
import { InlineError } from '@/components/ui/inline-error';
import { Input } from '@/components/ui/input';
import { PageLoading } from '@/components/ui/page-loading';
import { useCan } from '@/hooks/use-can';
import { useWorkspaceChannels } from '@/hooks/use-workspace-channels';
import { authFetch } from '@/lib/auth/client';
import { parseAllowedDomain, WIDGET_NAME_MAX } from '@/lib/webchat/config';
import type { WebWidgetDetail, WebWidgetSummary } from '@/lib/webchat/widgets';
import { SettingsPanelHead } from '../settings-panel-head';
import { SettingsBlock, SettingsGroup } from '../settings-row';
import { ChannelFlowsCard } from '../flows-card';
import { createBody, createWidgetRequest, loadWidgetRequest } from './webchat-actions';
import { WidgetTabs } from './widget-tabs';

const PLAN_PATH = '/settings?tab=plan';

export interface WebchatListState { widgets: WebWidgetSummary[]; limit: number | null; embedOrigin: string;
  /** The plan may hide the widget's "Powered by" line (v1.2-w6). */
  unbranded?: boolean }

export function WebchatSection() {
  const t = useTranslations('Webchat.settings');
  const canEdit = useCan('edit-settings');
  const { data: channels } = useWorkspaceChannels();
  const available = channels?.webchat?.available === true;

  if (!canEdit) {
    return (
      <div data-support-area="settings.webchat">
        <SettingsPanelHead title={t('title')} />
        <SettingsGroup footer={t('description')}>
          <SettingsBlock><p className="text-sm text-muted-foreground" data-testid="webchat-admin-only">{t('adminOnly')}</p></SettingsBlock>
        </SettingsGroup>
      </div>
    );
  }
  return <WebchatAdmin available={available} flows={channels?.webchat?.flows === true} />;
}

/** `initial` seeds the list (it is loaded on mount either way). `flows`: website chat flows are on (left-e). */
export function WebchatAdmin({ available, initial = null, flows = false }: { available: boolean; initial?: WebchatListState | null; flows?: boolean }) {
  const t = useTranslations('Webchat.settings');
  const tErrors = useTranslations('Webchat.errors');
  const [list, setList] = useState<WebchatListState | null>(initial);
  const [loadError, setLoadError] = useState(false);
  const [selected, setSelected] = useState<WebWidgetDetail | null>(null);
  const [opening, setOpening] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const [domain, setDomain] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setLoadError(false);
    try {
      const res = await authFetch('/api/webchat/widgets', { cache: 'no-store' });
      if (!res.ok) throw new Error('load');
      setList((await res.json()) as WebchatListState);
    } catch {
      setLoadError(true);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const open = async (id: string) => {
    setOpening(id);
    const result = await loadWidgetRequest(authFetch, id);
    setOpening(null);
    if (!result.ok) { toast.error(tErrors(result.key)); return; }
    setSelected(result.value);
  };

  const atLimit = !!list && list.limit !== null && list.widgets.length >= list.limit;
  const body = createBody(name, domain);
  const domainInvalid = domain.trim() !== '' && !parseAllowedDomain(domain);

  const create = async () => {
    if (!body) return;
    setBusy(true);
    const result = await createWidgetRequest(authFetch, body);
    setBusy(false);
    if (!result.ok) { toast.error(tErrors(result.key)); return; }
    toast.success(t('created'));
    setCreating(false);
    setName('');
    setDomain('');
    setSelected(result.value);
    void load();
  };

  if (selected && list) {
    return (
      <div className="space-y-6" data-support-area="settings.webchat">
        <SettingsPanelHead title={selected.name} className="mb-0" />
        <Button type="button" variant="ghost" size="sm" onClick={() => setSelected(null)}>
          <ChevronLeft className="size-4" aria-hidden />{t('back')}
        </Button>
        <WidgetTabs key={selected.id} widget={selected} canEdit embedOrigin={list.embedOrigin} available={available}
          canUnbrand={list.unbranded === true}
          onSaved={(widget) => { setSelected(widget); void load(); }}
          onDeleted={() => { setSelected(null); void load(); }}
          onDuplicated={(copy) => { setSelected(copy); void load(); }} />
      </div>
    );
  }

  return (
    <div data-support-area="settings.webchat">
      <SettingsPanelHead title={t('title')} />
      <div className="space-y-8">
      {!available && (
        <SettingsGroup>
          <SettingsBlock className="flex flex-wrap items-center gap-3">
            <p className="min-w-0 flex-1 text-sm text-muted-foreground" data-testid="webchat-plan-locked">{t('planLocked')}</p>
            <Link href={PLAN_PATH} className={buttonVariants({ variant: 'outline', size: 'sm' })}>{t('upgrade')}</Link>
          </SettingsBlock>
        </SettingsGroup>
      )}
      <SettingsGroup title={t('widgetsTitle')} footer={atLimit ? t('limitReached', { limit: list?.limit ?? 0 }) : t('description')}
        action={list && !creating ? (
          <Button type="button" size="sm" variant="ghost" disabled={!available || atLimit} onClick={() => setCreating(true)}
            data-testid="webchat-new-widget">
            <Plus className="size-4" aria-hidden />{t('newWidget')}
          </Button>
        ) : undefined}>
        {!list && !loadError && <SettingsBlock><PageLoading rows={2} /></SettingsBlock>}
        {!list && loadError && <SettingsBlock><InlineError message={tErrors('loadFailed')} onRetry={() => void load()} /></SettingsBlock>}
        {creating && (
          <SettingsBlock className="space-y-3" >
            <div className="space-y-1.5">
              <label htmlFor="webchat-new-name" className="text-sm font-medium text-foreground">{t('name')}</label>
              <Input id="webchat-new-name" value={name} maxLength={WIDGET_NAME_MAX} placeholder={t('namePlaceholder')}
                onChange={(event) => setName(event.target.value)} />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="webchat-new-domain" className="text-sm font-medium text-foreground">{t('firstDomain')}</label>
              <Input id="webchat-new-domain" value={domain} placeholder={t('domainPlaceholder')} aria-invalid={domainInvalid || undefined}
                onChange={(event) => setDomain(event.target.value)} />
              {domainInvalid && <p role="alert" className="text-xs text-destructive">{t('domainInvalid')}</p>}
            </div>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" onClick={() => setCreating(false)}>{t('cancel')}</Button>
              <Button type="button" onClick={() => void create()} disabled={busy || !body}>
                {busy && <Loader2 className="size-4 animate-spin" aria-hidden />}{t('create')}
              </Button>
            </div>
          </SettingsBlock>
        )}
        {list && list.widgets.length === 0 && !creating && (
          <SettingsBlock><p className="text-sm text-muted-foreground" data-testid="webchat-empty">{t('empty')}</p></SettingsBlock>
        )}
        {list && list.widgets.map((widget) => (
          <GroupedListRow key={widget.id} onClick={() => void open(widget.id)}
            leading={<MessagesSquare className="size-4 text-muted-foreground" aria-hidden />}
            title={<span className="flex items-center gap-2" data-testid="webchat-widget-row">
              <span className="truncate">{widget.name}</span>
              <Badge variant={widget.enabled ? 'secondary' : 'outline'}>{widget.enabled ? t('enabled') : t('off')}</Badge>
            </span>}
            subtitle={t('domainCount', { count: widget.allowed_domains.length })}
            trailing={opening === widget.id ? <Loader2 className="size-4 animate-spin" aria-hidden /> : t('manage')}
            chevron />
        ))}
      </SettingsGroup>
      {flows && <ChannelFlowsCard channel="webchat" canCreate={available} />}
      </div>
    </div>
  );
}
