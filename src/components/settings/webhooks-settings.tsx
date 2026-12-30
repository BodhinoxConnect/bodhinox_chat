'use client';
import { readableCode } from "@/lib/readable-code";
import { authFetch } from "@/lib/auth/client";

// ============================================================
// WebhooksSettings — Settings → API & webhooks
//
// Outbound webhook endpoints: Bodhinox POSTs signed JSON events to
// them. Any member sees the roster; admin+ can add, pause and delete
// (RequireRole here, admin-only routes + RLS on the server). The
// signing secret is revealed once at creation, like an API key.
// An endpoint switched off after a day of failed deliveries says so,
// and admins can open its delivery log (the last 100 attempts).
// ============================================================

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { AlertTriangle, Copy, History, Loader2, Plus, Trash2, Webhook } from 'lucide-react';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { PageLoading } from '@/components/ui/page-loading';
import { EmptyState } from '@/components/ui/empty-state';
import { Checkbox } from '@/components/ui/checkbox';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { RequireRole } from '@/components/auth/require-role';
import { useAuth } from '@/hooks/use-auth';
import { useWorkspaceChannels } from '@/hooks/use-workspace-channels';
import { isPaymentSwitchEvent } from '@/lib/events/payment-events-flag';
import {
  CALL_WEBHOOK_EVENTS,
  MESSENGER_WEBHOOK_CHANNEL,
  WEBCHAT_WEBHOOK_CHANNEL,
  WEBHOOK_CHANNELS,
  WEBHOOK_EVENTS,
  WEBHOOK_EVENT_DESCRIPTIONS,
  isCrmWebhookEvent,
  isSourceWebhookEvent,
  isTicketWebhookEvent,
  type WebhookChannel,
  type WebhookEvent,
} from '@/lib/webhooks/events';
import { whatsappPayUiEnabled } from '@/lib/payments/whatsapp-pay/enabled';
import { callingPublicEnabled } from '@/lib/whatsapp/calling/flag';
import type { ApiWebhookEndpoint } from '@/lib/webhooks/endpoints';
import type { StoredFailedDelivery } from '@/lib/webhooks/failed-payloads';
import type { WebhookDelivery } from '@/lib/webhooks/manage';

/** Hours of failure before delivery switches an endpoint off (DISABLE_AFTER_FAILING_MINUTES / 60). */
const DISABLE_AFTER_HOURS = 24;
import { useTranslations } from 'next-intl';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { InfoHint } from '@/components/ui/info-hint';
import { StoredDeliveries, WebhookResendButton, WebhookSuccessRate, type DeliveryStats } from './webhook-resend-button';
import { SETTINGS_ROW_HAIRLINE, SettingsGroup, SettingsLoading, SettingsMoreMenu, SettingsSheetFooter } from './settings-row';

export function WebhooksSettings() {
  const { canEditSettings } = useAuth();
  const t = useTranslations('Settings.webhooks');
  const { formatWith } = useWorkspaceTime();
  const fmtDate = (iso: string) => formatWith(iso, { year: 'numeric', month: 'short', day: 'numeric' });

  const [webhooks, setWebhooks] = useState<ApiWebhookEndpoint[]>([]);
  // WEBHOOK_CRM_EVENTS_ENABLED (v1.2-c), read from the list response.
  const [crmEvents, setCrmEvents] = useState(false);
  const [sourceEvents, setSourceEvents] = useState(false);
  // v1.3-o: sent to admins only, and only while API_LOGS_ENABLED is on.
  const [stats, setStats] = useState<DeliveryStats>({});
  const [loading, setLoading] = useState(true);
  const [createOpen, setCreateOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [logFor, setLogFor] = useState<ApiWebhookEndpoint | null>(null);
  // Channel choices appear once the workspace uses Instagram (or an endpoint already opted in).
  const { data: workspaceChannels } = useWorkspaceChannels();
  // Website chat (v1.2-w2): only while the workspace state carries it (WEBCHAT_ENABLED), or an endpoint already lists it.
  const workspaceWebchat = Boolean(workspaceChannels?.webchat);
  // Messenger (v2.3-f): the same way.
  const workspaceMessenger = Boolean(workspaceChannels?.messenger);
  const showChannels = Boolean(workspaceChannels?.channels.instagram.enabled)
    || webhooks.some((w) => w.channels.includes('instagram'))
    || workspaceWebchat || webhooks.some((w) => w.channels.includes(WEBCHAT_WEBHOOK_CHANNEL))
    || workspaceMessenger || webhooks.some((w) => w.channels.includes(MESSENGER_WEBHOOK_CHANNEL));

  const load = useCallback(async () => {
    try {
      const res = await authFetch('/api/account/webhooks', { cache: 'no-store' });
      const payload = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(payload.error || t('loadFailed'));
        return;
      }
      setWebhooks((payload as { webhooks: ApiWebhookEndpoint[] }).webhooks);
      setCrmEvents((payload as { crm_events_enabled?: boolean }).crm_events_enabled === true);
      setSourceEvents((payload as { source_events_enabled?: boolean }).source_events_enabled === true);
      setStats((payload as { delivery_stats?: DeliveryStats }).delivery_stats ?? {});
    } catch {
      toast.error(t('networkError'));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  async function mutate(id: string, init: RequestInit, failedMessage: string) {
    setBusy(id);
    try {
      const res = await authFetch(`/api/account/webhooks/${id}`, init);
      const payload = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(payload.error || failedMessage);
        return false;
      }
      return true;
    } catch {
      toast.error(t('networkError'));
      return false;
    } finally {
      setBusy(null);
    }
  }

  async function setActive(hook: ApiWebhookEndpoint, isActive: boolean) {
    const ok = await mutate(
      hook.id,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ is_active: isActive }),
      },
      t('updateFailed')
    );
    if (ok)
      setWebhooks((prev) =>
        prev.map((w) =>
          w.id === hook.id
            ? isActive
              ? { ...w, is_active: true, failure_count: 0, disabled_at: null, disabled_reason: null }
              : { ...w, is_active: false }
            : w
        )
      );
  }

  async function setChannels(hook: ApiWebhookEndpoint, channels: WebhookChannel[]) {
    const ok = await mutate(
      hook.id,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ channels }),
      },
      t('updateFailed')
    );
    if (ok) setWebhooks((prev) => prev.map((w) => (w.id === hook.id ? { ...w, channels } : w)));
  }

  async function remove(hook: ApiWebhookEndpoint) {
    if (await mutate(hook.id, { method: 'DELETE' }, t('deleteFailed'))) {
      toast.success(t('deleted'));
      setWebhooks((prev) => prev.filter((w) => w.id !== hook.id));
    }
  }

  if (loading) {
    return (
      <SettingsLoading rows={3} />
    );
  }

  // A card on the API & webhooks page: its title, with the description behind an info button, and one Add button.
  const groupTitle = (
    <>
      <span role="heading" aria-level={3}>{t('title')}</span>
      <InfoHint text={t('description')} className="-my-1.5" />
    </>
  );
  const addWebhook = (
    <RequireRole min="admin">
      <Button variant="outline" onClick={() => setCreateOpen(true)}>
        <Plus className="size-4" />
        {t('add')}
      </Button>
    </RequireRole>
  );

  return (
    <section className="animate-in fade-in-50 duration-200">
      {webhooks.length === 0 ? (
        <SettingsGroup title={groupTitle} action={addWebhook} footer={canEditSettings ? t('emptyAdminHint') : t('askAdminHint')}>
          <EmptyState icon={Webhook} title={t('empty')} />
        </SettingsGroup>
      ) : (
        <SettingsGroup title={groupTitle} action={addWebhook}>
            <ul>
              {webhooks.map((w) => (
                <li
                  key={w.id}
                  className={`${SETTINGS_ROW_HAIRLINE} flex min-h-11 flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center sm:gap-4`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="text-foreground truncate font-mono text-xs">{w.url}</span>
                      {!w.is_active && (
                        <Badge className="border-transparent bg-muted text-muted-foreground text-xs font-medium">
                          {t('paused')}
                        </Badge>
                      )}
                    </div>
                    <div className="mt-1.5 flex flex-wrap gap-1">
                      {w.events.map((e) => (
                        <Badge key={e} title={e} className="border-border bg-muted text-muted-foreground text-xs">
                          {readableCode(e)}
                        </Badge>
                      ))}
                    </div>
                    {showChannels && (
                      <ChannelChecks
                        idPrefix={`webhook-${w.id}`}
                        value={w.channels}
                        webchat={workspaceWebchat}
                        messenger={workspaceMessenger}
                        disabled={!canEditSettings || busy === w.id}
                        onChange={(channels) => setChannels(w, channels)}
                      />
                    )}
                    <p className="text-muted-foreground mt-1.5 text-xs">
                      {t('created', { date: fmtDate(w.created_at) })}
                      {' · '}
                      {w.last_delivery_at
                        ? t('lastDelivery', { date: fmtDate(w.last_delivery_at) })
                        : t('noDelivery')}
                      {w.failure_count > 0 ? ` · ${t('failures', { count: w.failure_count })}` : ''}
                      <WebhookSuccessRate stats={stats[w.id]} />
                    </p>
                    {!w.is_active && w.disabled_at && (
                      <WebhookDisabledNotice date={fmtDate(w.disabled_at)} reason={w.disabled_reason} />
                    )}
                  </div>

                  <RequireRole min="admin">
                    {/* The switch is the row's control; the delivery log and delete sit in its more menu. */}
                    <div className="flex items-center gap-2 self-start sm:self-auto">
                      {busy === w.id && <Loader2 className="text-muted-foreground size-4 animate-spin" />}
                      <Switch
                        checked={w.is_active}
                        disabled={busy === w.id}
                        onCheckedChange={(checked) => setActive(w, checked)}
                        aria-label={w.is_active ? t('pause') : t('resume')}
                      />
                      <SettingsMoreMenu
                        actions={[
                          { label: t('viewLog'), icon: History, onSelect: () => setLogFor(w) },
                          { label: t('delete'), icon: Trash2, destructive: true, disabled: busy === w.id, onSelect: () => void remove(w) },
                        ]}
                      />
                    </div>
                  </RequireRole>
                </li>
              ))}
            </ul>
        </SettingsGroup>
      )}

      <CreateWebhookDialog open={createOpen} onOpenChange={setCreateOpen} onCreated={load} showChannels={showChannels}
        webchat={workspaceWebchat} messenger={workspaceMessenger} crmEvents={crmEvents} tickets={workspaceChannels?.tickets === true} sourceEvents={sourceEvents}
        paymentEvents={workspaceChannels?.paymentEvents === true} />
      {logFor && <DeliveryLogDialog key={logFor.id} hook={logFor} onClose={() => setLogFor(null)} />}
    </section>
  );
}

// ------------------------------------------------------------
// Delivery log — the endpoint's latest attempts (admins and owners).
// ------------------------------------------------------------

// Mounted per endpoint (keyed), so each opening starts from a fresh loading state.
function DeliveryLogDialog({ hook, onClose }: { hook: ApiWebhookEndpoint; onClose: () => void }) {
  const t = useTranslations('Settings.webhooks');
  const { formatWith } = useWorkspaceTime();
  const [rows, setRows] = useState<WebhookDelivery[] | null>(null);
  const [stored, setStored] = useState<StoredFailedDelivery[]>([]);
  const [failed, setFailed] = useState(false);
  const id = hook.id;

  useEffect(() => {
    let cancelled = false;
    authFetch(`/api/account/webhooks/${id}/deliveries`, { cache: 'no-store' })
      .then(async (res) => {
        const payload = await res.json().catch(() => ({}));
        if (cancelled) return;
        if (!res.ok) setFailed(true);
        else {
          const log = payload as { deliveries: WebhookDelivery[]; stored?: StoredFailedDelivery[] };
          setRows(log.deliveries);
          setStored(log.stored ?? []);
        }
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [id]);

  return (
    <Sheet open onOpenChange={(open) => (open ? undefined : onClose())}>
      <SheetContent size="lg" className="w-full gap-4 overflow-y-auto p-4">
        <SheetHeader className="p-0 pr-8">
          <SheetTitle className="text-popover-foreground">{t('viewLog')}</SheetTitle>
          <SheetDescription className="text-muted-foreground">
            <span className="block truncate font-mono text-xs">{hook.url}</span>
            {t('logDesc')}
          </SheetDescription>
        </SheetHeader>
        {failed ? (
          <p className="text-sm text-red-600 dark:text-red-400">{t('logLoadFailed')}</p>
        ) : rows === null ? (
          <PageLoading rows={3} />
        ) : rows.length === 0 ? (
          <p className="text-muted-foreground text-sm">{t('logEmpty')}</p>
        ) : (
          <ul className="divide-border divide-y text-xs">
            {rows.map((row) => (
              <li key={row.id} className="flex items-center gap-2 py-2">
                <Badge
                  className={
                    row.outcome === 'delivered'
                      ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400'
                      : 'border-red-500/30 bg-red-500/10 text-red-600 dark:text-red-400'
                  }
                >
                  {row.outcome === 'delivered' ? t('logDelivered') : t('logFailed')}
                </Badge>
                <span className="text-foreground font-mono">{row.event}</span>
                <span className="text-muted-foreground">
                  {t('logAttempt', { attempt: row.attempt })}
                  {row.http_status ? ` · HTTP ${row.http_status}` : ''}
                  {row.error && row.error !== 'http_status' ? ` · ${t.has(`logErrors.${row.error}`) ? t(`logErrors.${row.error}`) : t('logErrors.other')}` : ''}
                </span>
                {row.resend && row.delivery_id && (
                  <WebhookResendButton endpointId={id} deliveryId={row.delivery_id} state={row.resend}
                    onQueued={() => setRows((prev) => prev?.map((r) => (r.id === row.id ? { ...r, resend: 'queued' } : r)) ?? null)} />
                )}
                <span className="text-muted-foreground ml-auto shrink-0">{formatWith(row.created_at, { dateStyle: 'medium', timeStyle: 'medium' })}</span>
              </li>
            ))}
          </ul>
        )}
        <StoredDeliveries endpointId={id} rows={stored}
          formatTime={(iso) => formatWith(iso, { dateStyle: 'medium', timeStyle: 'medium' })}
          onQueued={(deliveryId) => setStored((prev) => prev.map((r) => (r.delivery_id === deliveryId ? { ...r, resend: 'queued' } : r)))} />
      </SheetContent>
    </Sheet>
  );
}

// ------------------------------------------------------------
// Create dialog — form → one-time secret reveal.
// ------------------------------------------------------------

/** The channel boxes: website chat (v1.2-w2) and Messenger (v2.3-f) only while the workspace state carries them, or the endpoint already lists them. */
export function webhookChannelOptions(webchat: boolean, value: readonly WebhookChannel[], messenger = false): WebhookChannel[] {
  return [
    ...WEBHOOK_CHANNELS,
    ...(webchat || value.includes(WEBCHAT_WEBHOOK_CHANNEL) ? [WEBCHAT_WEBHOOK_CHANNEL] : []),
    ...(messenger || value.includes(MESSENGER_WEBHOOK_CHANNEL) ? [MESSENGER_WEBHOOK_CHANNEL] : []),
  ];
}

/**
 * The channels an endpoint receives events from. The last checked channel
 * cannot be unchecked: an endpoint always receives at least one.
 */
function ChannelChecks({
  idPrefix,
  value,
  webchat = false,
  messenger = false,
  disabled,
  onChange,
}: {
  idPrefix: string;
  value: WebhookChannel[];
  /** Offer website chat (the workspace state carries it); an endpoint that lists it always shows it. */
  webchat?: boolean;
  /** The same for Messenger. */
  messenger?: boolean;
  disabled: boolean;
  onChange: (channels: WebhookChannel[]) => void;
}) {
  const t = useTranslations('Settings.webhooks.channels');
  const options = webhookChannelOptions(webchat, value, messenger);
  return (
    <fieldset className="mt-1.5 space-y-1">
      <legend className="text-muted-foreground text-xs">{t('label')}</legend>
      <div className="flex flex-wrap gap-3">
        {options.map((channel) => {
          const checked = value.includes(channel);
          const id = `${idPrefix}-${channel}`;
          return (
            <label key={channel} htmlFor={id} className="flex cursor-pointer items-center gap-1.5 text-xs text-foreground">
              <Checkbox
                id={id}
                checked={checked}
                disabled={disabled || (checked && value.length === 1)}
                onCheckedChange={(next) =>
                  onChange(options.filter((c) => (c === channel ? next === true : value.includes(c))))
                }
              />
              {t(channel)}
            </label>
          );
        })}
      </div>
      <p className="text-muted-foreground text-xs">
        {value.includes('instagram') ? t('instagramNote') : t('help')}
      </p>
      {value.includes(WEBCHAT_WEBHOOK_CHANNEL) && <p className="text-muted-foreground text-xs">{t('webchatNote')}</p>}
      {value.includes(MESSENGER_WEBHOOK_CHANNEL) && <p className="text-muted-foreground text-xs">{t('messengerNote')}</p>}
    </fieldset>
  );
}

/** When and why delivery switched an endpoint off. */
export function WebhookDisabledNotice({ date, reason }: { date: string; reason: string | null }) {
  const t = useTranslations('Settings.webhooks');
  return (
    <p role="status" className="mt-1.5 flex items-start gap-1.5 text-xs text-amber-700 dark:text-amber-400">
      <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
      {reason === 'receiver_gone' ? t('disabledGoneNotice', { date }) : t('disabledNotice', { date, hours: DISABLE_AFTER_HOURS })}
    </p>
  );
}

/** The events an endpoint can subscribe to here: those of a feature that is off are left out. */
export function webhookEventOptions(crmEvents = false, tickets = false, sourceEvents = false, paymentEvents = false): WebhookEvent[] {
  return WEBHOOK_EVENTS.filter((event) => (event !== 'whatsapp_pay.paid' || whatsappPayUiEnabled())
    && (callingPublicEnabled() || !CALL_WEBHOOK_EVENTS.includes(event))
    && (crmEvents || !isCrmWebhookEvent(event))
    && (tickets || !isTicketWebhookEvent(event))
    && (sourceEvents || !isSourceWebhookEvent(event))
    && (paymentEvents || !isPaymentSwitchEvent(event)));
}

function CreateWebhookDialog({
  open,
  onOpenChange,
  onCreated,
  showChannels,
  webchat,
  messenger,
  crmEvents,
  tickets,
  sourceEvents,
  paymentEvents,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: () => void;
  showChannels: boolean;
  webchat: boolean;
  messenger: boolean;
  crmEvents: boolean;
  tickets: boolean;
  sourceEvents: boolean;
  paymentEvents: boolean;
}) {
  const t = useTranslations('Settings.webhooks');
  const [url, setUrl] = useState('');
  const [events, setEvents] = useState<WebhookEvent[]>([]);
  const [channels, setChannels] = useState<WebhookChannel[]>(['whatsapp']);
  const [submitting, setSubmitting] = useState(false);
  const [secret, setSecret] = useState<string | null>(null);

  function close() {
    setUrl('');
    setEvents([]);
    setChannels(['whatsapp']);
    setSubmitting(false);
    setSecret(null);
    onOpenChange(false);
  }

  async function handleCreate() {
    setSubmitting(true);
    try {
      const res = await authFetch('/api/account/webhooks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: url.trim(), events, channels }),
      });
      const payload = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(payload.error || t('createFailed'));
        return;
      }
      setSecret((payload as { webhook: { secret: string } }).webhook.secret);
      onCreated();
    } catch {
      toast.error(t('networkError'));
    } finally {
      setSubmitting(false);
    }
  }

  async function copySecret() {
    if (!secret) return;
    try {
      await navigator.clipboard.writeText(secret);
      toast.success(t('copySuccess'));
    } catch {
      toast.error(t('copyFailed'));
    }
  }

  return (
    <Sheet open={open} onOpenChange={(next) => (next ? onOpenChange(true) : close())}>
      <SheetContent size="md" className="w-full gap-4 overflow-y-auto p-4">
        {secret ? (
          <>
            <SheetHeader className="p-0 pr-8">
              <SheetTitle className="text-popover-foreground">{t('secretTitle')}</SheetTitle>
              <SheetDescription className="text-muted-foreground">{t('secretDesc')}</SheetDescription>
            </SheetHeader>
            <div className="flex gap-2">
              <Input readOnly value={secret} className="font-mono text-xs" onFocus={(e) => e.currentTarget.select()} />
              <Button type="button" variant="outline" onClick={copySecret}>
                <Copy className="size-4" />
                {t('copy')}
              </Button>
            </div>
            <SettingsSheetFooter>
              <Button onClick={close}>{t('done')}</Button>
            </SettingsSheetFooter>
          </>
        ) : (
          <>
            <SheetHeader className="p-0 pr-8">
              <SheetTitle className="text-popover-foreground">{t('newTitle')}</SheetTitle>
              <SheetDescription className="text-muted-foreground">{t('newDesc')}</SheetDescription>
            </SheetHeader>
            <div className="space-y-4">
              <div className="space-y-1.5">
                <Label htmlFor="webhook-url" className="text-muted-foreground">
                  {t('urlLabel')}
                </Label>
                <Input
                  id="webhook-url"
                  type="url"
                  inputMode="url"
                  value={url}
                  placeholder="https://example.com/bodhinox/webhook"
                  onChange={(e) => setUrl(e.target.value)}
                />
              </div>
              <div className="space-y-2">
                <Label className="text-muted-foreground">{t('eventsLabel')}</Label>
                <div className="border-border space-y-2 rounded-md border p-3">
                  {webhookEventOptions(crmEvents, tickets, sourceEvents, paymentEvents).map((event) => (
                    <label key={event} className="flex cursor-pointer items-start gap-2.5">
                      <Checkbox
                        checked={events.includes(event)}
                        onCheckedChange={(checked) =>
                          setEvents((prev) =>
                            checked === true ? [...prev, event] : prev.filter((e) => e !== event)
                          )
                        }
                        className="mt-0.5"
                      />
                      <span className="min-w-0">
                        <span className="text-foreground block font-mono text-xs">{event}</span>
                        <span className="text-muted-foreground block text-xs">
                          {WEBHOOK_EVENT_DESCRIPTIONS[event]}
                        </span>
                      </span>
                    </label>
                  ))}
                </div>
              </div>
              {showChannels && (
                <ChannelChecks idPrefix="webhook-new" value={channels} webchat={webchat} messenger={messenger} disabled={submitting} onChange={setChannels} />
              )}
            </div>
            <SettingsSheetFooter>
              <Button
                variant="outline"
                onClick={close}
              >
                {t('cancel')}
              </Button>
              <Button onClick={handleCreate} disabled={submitting || !url.trim() || events.length === 0}>
                {submitting ? <Loader2 className="size-4 animate-spin" /> : null}
                {t('create')}
              </Button>
            </SettingsSheetFooter>
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}
