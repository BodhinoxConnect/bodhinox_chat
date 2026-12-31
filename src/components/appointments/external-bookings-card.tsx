'use client';

/**
 * Booking apps (v2.2-h): connect Calendly or Zoho Bookings, so bookings made there appear here as read-only
 * appointments with the usual confirmation and reminders. Admins only; the server checks again. Renders nothing while
 * EXTERNAL_BOOKINGS_ENABLED is off (the list then answers 404). A Zoho address holds its secret, so it is shown once;
 * the Calendly token is sent once and never kept.
 */
import { useCallback, useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Copy, Pencil, Plus, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { InlineError } from '@/components/ui/inline-error';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { OptionSelect } from '@/components/ui/option-select';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Switch } from '@/components/ui/switch';
import { useFormatter } from '@/lib/format/use-formatter';
import { EXTERNAL_BOOKING_PROVIDERS, type ExternalBookingProvider } from '@/lib/integrations/external-bookings/config';
import type { BookingConnection } from '@/lib/integrations/external-bookings/store';
import { apiRequest, useFailureText, type ApiFailure, type ApiResult, type AppointmentConfig } from './shared';

const API = '/api/appointments/external-connections';

export type CardLoad = { state: 'hidden' } | { state: 'failed' } | { state: 'ready'; connections: BookingConnection[] };

/** 404 is the switch off; 401, 402 and 403 are members or plans without this: all show nothing (pure; tested). */
export function cardLoad(r: ApiResult<{ connections?: BookingConnection[] }>): CardLoad {
  if (r.ok) return { state: 'ready', connections: r.data.connections ?? [] };
  return [401, 402, 403, 404].includes(r.status) ? { state: 'hidden' } : { state: 'failed' };
}

/** To confirm with a real Zoho Bookings account before the switch goes on: the exact Deluge syntax. */
export function delugeSnippet(url: string, event: 'booked' | 'rescheduled' | 'cancelled'): string {
  return `payload = Map();
payload.put("event","${event}");
payload.put("booking",bookingInfo);
invokeurl
[
  url :"${url}"
  type :POST
  parameters:payload.toString()
  headers:{"Content-Type":"application/json"}
];`;
}

/** The one time a Zoho address is shown, with the three scripts to paste into Zoho Bookings. */
export function ZohoSetup({ url }: { url: string }) {
  const t = useTranslations('Appointments.externalBookings');
  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(t('copied'));
    } catch {
      toast.error(t('copyFailed'));
    }
  };
  return (
    <div className="space-y-4 text-sm">
      <div className="space-y-2">
        <div className="flex items-center gap-2">
          <code data-testid="external-booking-url" className="min-w-0 flex-1 break-all rounded bg-muted px-2 py-1 text-xs">{url}</code>
          <Button type="button" variant="outline" size="icon" className="size-11 sm:size-8" onClick={() => void copy(url)} aria-label={t('copyAddress')}>
            <Copy className="h-3.5 w-3.5" />
          </Button>
        </div>
        <p className="text-xs text-muted-foreground">{t('urlShownOnce')}</p>
      </div>
      <p>{t('snippetHelp')}</p>
      {(['booked', 'rescheduled', 'cancelled'] as const).map((event) => (
        <div key={event} className="space-y-1">
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium">{t(`snippets.${event}`)}</span>
            <Button type="button" variant="outline" size="sm" onClick={() => void copy(delugeSnippet(url, event))}>
              <Copy className="h-3.5 w-3.5" />{t('copyScript')}
            </Button>
          </div>
          <pre className="overflow-x-auto rounded bg-muted p-2 text-xs">{delugeSnippet(url, event)}</pre>
        </div>
      ))}
    </div>
  );
}

export function ConnectionList({ connections, config, busy, onToggle, onEdit, onRemove }: {
  connections: BookingConnection[];
  config: AppointmentConfig;
  busy: boolean;
  onToggle: (c: BookingConnection, enabled: boolean) => void;
  onEdit: (c: BookingConnection) => void;
  onRemove: (c: BookingConnection) => void;
}) {
  const t = useTranslations('Appointments.externalBookings');
  const format = useFormatter();
  const when = (iso: string) => format.dateTime(new Date(iso), { dateStyle: 'medium', timeStyle: 'short' });
  if (!connections.length) return <p className="text-muted-foreground">{t('empty')}</p>;
  return (
    <ul className="divide-y divide-separator overflow-hidden rounded-group border border-separator bg-grouped-surface">
      {connections.map((c) => (
        <li key={c.id} className="flex items-start gap-3 px-4 py-3 max-sm:flex-wrap">
          <div className="min-w-0 flex-1 space-y-0.5 max-sm:basis-full">
            <p className="truncate font-medium">{c.name}</p>
            <p className="text-xs text-muted-foreground">
              {[t(`providers.${c.provider}`), config.services.find((s) => s.id === c.service_id)?.name,
                config.locations.find((l) => l.id === c.location_id)?.name].filter(Boolean).join(' · ')}
            </p>
            <p className="text-xs text-muted-foreground">
              {c.last_received_at ? t('lastReceived', { time: when(c.last_received_at) }) : t('neverReceived')}
            </p>
            {c.calendly_scope === 'user' && <p className="text-xs text-muted-foreground">{t('scopeUser')}</p>}
            {c.last_problem && c.last_problem_at && (
              <p className="text-xs text-destructive" data-problem={c.last_problem}>
                {t(`problems.${c.last_problem}`)} · {when(c.last_problem_at)}
              </p>
            )}
          </div>
          <div className="ms-auto flex shrink-0 items-center gap-2">
            <Switch checked={c.enabled} disabled={busy} onCheckedChange={(v) => onToggle(c, v)} aria-label={t('enabledFor', { name: c.name })} />
            <Button type="button" variant="ghost" size="icon" className="size-11 sm:size-8" disabled={busy} onClick={() => onEdit(c)}
              aria-label={t('editFor', { name: c.name })}>
              <Pencil className="h-4 w-4" />
            </Button>
            <Button type="button" variant="ghost" size="icon" className="size-11 sm:size-8" disabled={busy} onClick={() => onRemove(c)}
              aria-label={t('removeFor', { name: c.name })}>
              <Trash2 className="h-4 w-4" />
            </Button>
          </div>
        </li>
      ))}
    </ul>
  );
}

export function ExternalBookingsCard({ config }: { config: AppointmentConfig }) {
  const t = useTranslations('Appointments.externalBookings');
  const ts = useTranslations('Appointments.sheet');
  const failureText = useFailureText();
  const confirm = useConfirm();
  const [load, setLoad] = useState<CardLoad>({ state: 'hidden' });
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<BookingConnection | null>(null);
  const [address, setAddress] = useState<string | null>(null);

  const reload = useCallback(async () => setLoad(cardLoad(await apiRequest<{ connections?: BookingConnection[] }>(API))), []);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void reload();
  }, [reload]);

  const refused = (r: ApiFailure) => toast.error(r.code && t.has(`errors.${r.code}` as never) ? t(`errors.${r.code}` as never) : failureText(r));

  async function change(path: string, method: 'PATCH' | 'DELETE', body?: unknown): Promise<boolean> {
    setBusy(true);
    const r = await apiRequest(`${API}/${path}`, { method, body });
    setBusy(false);
    if (!r.ok) { refused(r); return false; }
    await reload();
    return true;
  }

  async function edit(c: BookingConnection, body: Record<string, unknown>) {
    if (!(await change(c.id, 'PATCH', body))) return;
    setEditing(null);
    toast.success(ts('saved'));
  }

  async function create(body: Record<string, unknown>) {
    setBusy(true);
    const r = await apiRequest<{ url?: string }>(API, { method: 'POST', body });
    setBusy(false);
    if (!r.ok) return void refused(r);
    setAdding(false);
    if (r.data.url) setAddress(r.data.url);
    else toast.success(t('connected'));
    await reload();
  }

  async function remove(c: BookingConnection) {
    const body = t(c.provider === 'calendly' ? 'removeCalendly' : 'removeZoho');
    if (await confirm({ title: t('removeConfirm', { name: c.name }), body, confirmLabel: t('remove'), destructive: true })) await change(c.id, 'DELETE');
  }

  if (load.state === 'hidden') return null;
  if (load.state === 'failed') return <InlineError message={t('loadFailed')} onRetry={() => void reload()} />;
  return (
    <section data-testid="external-bookings" className="space-y-3">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="font-semibold">{t('title')}</h3>
          <p className="text-[11px] text-muted-foreground">{t('description')}</p>
        </div>
        <Button type="button" size="sm" variant="outline" className="shrink-0" onClick={() => setAdding(true)}><Plus className="h-4 w-4" />{t('add')}</Button>
      </div>
      <ConnectionList connections={load.connections} config={config} busy={busy}
        onToggle={(c, enabled) => void change(c.id, 'PATCH', { enabled })} onEdit={setEditing} onRemove={(c) => void remove(c)} />
      <p className="text-[11px] text-muted-foreground">{t('templateHint')}</p>

      <Sheet open={adding} onOpenChange={setAdding}>
        <SheetContent size="md" className="w-full gap-4 overflow-y-auto p-4">
          {adding && <ConnectForm config={config} busy={busy} onSubmit={(body) => void create(body)} />}
        </SheetContent>
      </Sheet>
      <Sheet open={editing !== null} onOpenChange={(open) => { if (!open) setEditing(null); }}>
        <SheetContent size="md" className="w-full gap-4 overflow-y-auto p-4">
          {editing && <ConnectForm config={config} busy={busy} connection={editing} onSubmit={(body) => void edit(editing, body)} />}
        </SheetContent>
      </Sheet>
      <Sheet open={address !== null} onOpenChange={(open) => { if (!open) setAddress(null); }}>
        <SheetContent size="md" className="w-full gap-4 overflow-y-auto p-4">
          <SheetHeader className="p-0 pr-8">
            <SheetTitle>{t('addressTitle')}</SheetTitle>
            <SheetDescription>{t('addressDesc')}</SheetDescription>
          </SheetHeader>
          {address && <ZohoSetup url={address} />}
          <SheetFooter className="flex-row justify-end p-0"><Button type="button" onClick={() => setAddress(null)}>{t('done')}</Button></SheetFooter>
        </SheetContent>
      </Sheet>
    </section>
  );
}

/** Connects a booking app or, with `connection`, changes its settings: never its app, token or address. */
export function ConnectForm({ config, busy, connection, onSubmit }: {
  config: AppointmentConfig; busy: boolean; connection?: BookingConnection; onSubmit: (body: Record<string, unknown>) => void;
}) {
  const t = useTranslations('Appointments.externalBookings');
  const ts = useTranslations('Appointments.sheet');
  // An archived one that the connection still has is shown, but another must be chosen.
  const services = config.services.filter((s) => !s.archived_at || s.id === connection?.service_id);
  const locations = config.locations.filter((l) => !l.archived_at || l.id === connection?.location_id);
  const [provider, setProvider] = useState<ExternalBookingProvider>(connection?.provider ?? 'calendly');
  const [name, setName] = useState(connection?.name ?? '');
  const [service, setService] = useState(connection?.service_id ?? services[0]?.id ?? '');
  const [location, setLocation] = useState(connection?.location_id ?? locations[0]?.id ?? '');
  const [country, setCountry] = useState(connection?.default_country_code ?? '');
  const [phoneField, setPhoneField] = useState(connection?.phone_field ?? '');
  const [token, setToken] = useState('');
  const needsToken = !connection && provider === 'calendly';
  const serviceGone = service && !services.some((s) => s.id === service && !s.archived_at);
  const locationGone = location && !locations.some((l) => l.id === location && !l.archived_at);
  const ready = name.trim() && service && !serviceGone && location && !locationGone && (!needsToken || token.trim());

  return (
    <form className="space-y-4 text-sm" onSubmit={(e) => {
      e.preventDefault();
      if (!ready || busy) return;
      onSubmit({
        ...(connection ? {} : { provider }), name: name.trim(), service_id: service, location_id: location,
        default_country_code: country.trim().replace(/^\+/, '') || null, phone_field: phoneField.trim() || null,
        ...(needsToken ? { access_token: token.trim() } : {}),
      });
    }}>
      <SheetHeader className="p-0 pr-8">
        <SheetTitle>{connection ? t('editFor', { name: connection.name }) : t('add')}</SheetTitle>
        <SheetDescription>{connection ? t(`providers.${provider}`) : t('description')}</SheetDescription>
      </SheetHeader>
      {!connection && <SegmentedControl aria-label={t('provider')} value={provider} onValueChange={setProvider}
        options={EXTERNAL_BOOKING_PROVIDERS.map((p) => ({ value: p, label: t(`providers.${p}`) }))} />}
      <div className="space-y-1">
        <Label htmlFor="extbk-name">{t('name')}</Label>
        <Input id="extbk-name" maxLength={80} value={name} onChange={(e) => setName(e.target.value)} />
      </div>
      <div className="space-y-1">
        <Label htmlFor="extbk-service">{t('service')}</Label>
        <OptionSelect id="extbk-service" invalid={!!serviceGone} aria-describedby={serviceGone ? 'extbk-service-gone' : undefined} value={service} onValueChange={setService} options={services.map((s) => ({ value: s.id, label: s.name, disabled: !!s.archived_at }))} />
        {serviceGone && <p id="extbk-service-gone" className="text-xs text-destructive">{t('errors.service_not_found')}</p>}
        <p className="text-[11px] text-muted-foreground">{t('targetHelp')}</p>
      </div>
      <div className="space-y-1">
        <Label htmlFor="extbk-location">{t('location')}</Label>
        <OptionSelect id="extbk-location" invalid={!!locationGone} aria-describedby={locationGone ? 'extbk-location-gone' : undefined} value={location} onValueChange={setLocation} options={locations.map((l) => ({ value: l.id, label: l.name, disabled: !!l.archived_at }))} />
        {locationGone && <p id="extbk-location-gone" className="text-xs text-destructive">{t('errors.location_not_found')}</p>}
      </div>
      {(!services.length || !locations.length) && <p className="text-xs text-destructive">{t('needsTarget')}</p>}
      <div className="space-y-1">
        <Label htmlFor="extbk-phone">{t('phoneField')}</Label>
        <Input id="extbk-phone" maxLength={120} value={phoneField} onChange={(e) => setPhoneField(e.target.value)} />
        <p className="text-[11px] text-muted-foreground">{t('phoneFieldHelp')}</p>
      </div>
      <div className="space-y-1">
        <Label htmlFor="extbk-country">{t('country')}</Label>
        <Input id="extbk-country" inputMode="numeric" maxLength={4} placeholder="91" value={country} onChange={(e) => setCountry(e.target.value)} />
        <p className="text-[11px] text-muted-foreground">{t('countryHelp')}</p>
      </div>
      {needsToken && (
        <div className="space-y-1">
          <Label htmlFor="extbk-token">{t('token')}</Label>
          <Input id="extbk-token" type="password" autoComplete="off" maxLength={2000} value={token} onChange={(e) => setToken(e.target.value)} />
          <p className="text-[11px] text-muted-foreground">{t('tokenHelp', { scopes: 'webhooks:write, scheduled_events:read, users:read' })}</p>
        </div>
      )}
      <SheetFooter className="flex-row justify-end p-0"><Button type="submit" disabled={!ready || busy}>{connection ? ts('save') : t('connect')}</Button></SheetFooter>
    </form>
  );
}
