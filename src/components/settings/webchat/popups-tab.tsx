'use client';

/**
 * A website chat widget's Pop-ups tab (v2.2-f, listed only while WEBCHAT_POPUPS_ENABLED is on: widget.popups_available). The
 * list with its switches, the editor with a plain preview of the card, and the newest leads of one pop-up. A pop-up sends
 * nothing: the reply goes out only after the visitor sends the WhatsApp message first. The server checks everything again.
 */
import { useEffect, useState, type ReactNode } from 'react';
import { Loader2, Plus } from 'lucide-react';
import { toast } from 'sonner';
import { useFormatter, useTranslations } from 'next-intl';

import { AreaLink } from '@/components/auth/area-link';
import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { Input } from '@/components/ui/input';
import { OptionSelect } from '@/components/ui/option-select';
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { authFetch } from '@/lib/auth/client';
import { cn } from '@/lib/utils';
import { MAX_POPUPS_PER_WIDGET } from '@/lib/webchat/config';
import { MAX_PATTERNS, SECONDS_MAX, type DeviceRule, type PageMode } from '@/lib/webchat/display-rules';
import type { PopupLead, PopupNumber, PopupRow } from '@/lib/webchat/popup-store';
import {
  parsePopupInput, POPUP_KINDS, POPUP_LIMITS, REPEAT_DAYS_DEFAULT, REPEAT_DAYS_MAX, type PopupInput, type PopupKind,
} from '@/lib/webchat/popups';
import { SETTINGS_ROW_HAIRLINE, SettingsBlock, SettingsGroup, SettingsRow, SettingsSwitchRow } from '../settings-row';
import { deletePopupWithConfirm, loadPopupLeads, loadPopups, savePopup, type PopupsPayload } from './webchat-actions';
import type { WidgetTabProps } from './widget-tabs';

/** The editor's fields as typed: pages as one text, numbers as text (blank = off where that is allowed). */
export interface PopupDraft {
  name: string; kind: PopupKind; enabled: boolean; number: string; headline: string; body: string; button: string; badge: string; finePrint: string;
  collectPhone: boolean; mode: PageMode; patterns: string; devices: DeviceRule; seconds: string; scroll: string; repeatDays: string;
  message: string; reply: string;
}

const text = (value: number | null) => (value === null ? '' : String(value));

export function draftOfPopup(popup: PopupInput): PopupDraft {
  const { content, rules } = popup;
  return {
    name: popup.name, kind: popup.kind, enabled: popup.enabled, number: popup.whatsapp_config_id, headline: content.headline, body: content.body,
    button: content.button_label, badge: content.badge, finePrint: content.fine_print, collectPhone: content.collect_phone,
    mode: rules.pages.mode, patterns: rules.pages.patterns.join('\n'), devices: rules.devices, seconds: text(rules.after_seconds),
    scroll: text(rules.scroll_percent), repeatDays: text(rules.repeat_days), message: popup.message_text, reply: popup.reply_text,
  };
}

const number = (value: string) => (/^\d{1,4}$/.test(value.trim()) ? Number(value) : NaN);
const orOff = (value: string) => (value.trim() ? number(value) : null);

/** What is sent; null while a field is not valid. */
export function popupOf(draft: PopupDraft): PopupInput | null {
  return parsePopupInput({
    name: draft.name, kind: draft.kind, enabled: draft.enabled, whatsapp_config_id: draft.number,
    content: { headline: draft.headline, body: draft.body, button_label: draft.button, badge: draft.badge, fine_print: draft.finePrint,
      collect_phone: draft.collectPhone },
    rules: { pages: { mode: draft.mode, patterns: draft.patterns.split('\n').map((line) => line.trim()).filter(Boolean) }, devices: draft.devices,
      after_seconds: orOff(draft.seconds), scroll_percent: orOff(draft.scroll), repeat_days: number(draft.repeatDays) },
    message_text: draft.message, reply_text: draft.reply,
  });
}

/** The card as the site shows it, drawn with plain elements. */
export function PopupPreview({ draft }: { draft: PopupDraft }) {
  const t = useTranslations('Webchat.settings.popups');
  const tWidget = useTranslations('WebchatWidget');
  return (
    <div role="group" aria-label={t('preview')} data-testid="webchat-popup-preview"
      className={cn('mx-auto w-full max-w-[22.5rem] rounded-2xl border border-border bg-white p-6 text-[15px] leading-snug whitespace-pre-line text-gray-900 shadow-sm [overflow-wrap:anywhere]',
        draft.kind !== 'welcome' && 'text-center')}>
      <p className="text-xl font-bold">{draft.headline}</p>
      {draft.body && <p className="mt-2">{draft.body}</p>}
      {draft.kind === 'coupon' && draft.badge && (
        <p className="mt-3.5"><span className="inline-block rounded-lg border-2 border-dashed border-current px-4 py-2 font-bold">{draft.badge}</span></p>
      )}
      {draft.collectPhone && (
        <div className="mt-3.5 text-start text-[13px]">{tWidget('popupPhone')}<span className="mt-1 block h-11 rounded-lg border border-gray-500" /></div>
      )}
      <p className="mt-4 rounded-full bg-[#075e54] px-4 py-3 text-center font-semibold text-white">{draft.button || tWidget('popupButton')}</p>
      {draft.finePrint && <p className="mt-2 text-xs text-gray-600">{draft.finePrint}</p>}
    </div>
  );
}

export function PopupForm({ draft, numbers, locked, onChange }: {
  draft: PopupDraft; numbers: PopupNumber[]; locked: boolean; onChange(next: Partial<PopupDraft>): void;
}) {
  const t = useTranslations('Webchat.settings.popups');
  const tRules = useTranslations('Webchat.settings.rules');
  const tWidget = useTranslations('WebchatWidget');
  const row = (field: keyof PopupDraft, control: (id: string) => ReactNode, hint?: string) => (
    <SettingsRow label={t(`field.${field}`)} hint={hint} htmlFor={`webchat-popup-${field}`}>{control(`webchat-popup-${field}`)}</SettingsRow>
  );
  const input = (field: 'name' | 'headline' | 'button' | 'badge' | 'message', maxLength: number, hint?: string, placeholder?: string) =>
    row(field, (id) => <Input id={id} value={draft[field]} maxLength={maxLength} disabled={locked} placeholder={placeholder}
      onChange={(event) => onChange({ [field]: event.target.value })} />, hint);
  const area = (field: 'body' | 'finePrint' | 'reply', maxLength: number, rows: number, hint?: string) =>
    row(field, (id) => <Textarea id={id} rows={rows} value={draft[field]} maxLength={maxLength} disabled={locked}
      onChange={(event) => onChange({ [field]: event.target.value })} />, hint);
  const numeric = (field: 'seconds' | 'scroll' | 'repeatDays', max: number, optional: boolean) => {
    const value = optional ? orOff(draft[field]) : number(draft[field]);
    const bad = value !== null && !(value >= 1 && value <= max);
    return row(field, (id) => <Input id={id} type="number" inputMode="numeric" min={1} max={max} step={1} value={draft[field]} disabled={locked}
      placeholder={optional ? tRules('blankOff') : undefined} aria-invalid={bad || undefined}
      onChange={(event) => onChange({ [field]: event.target.value })} />);
  };
  return (
    <div className="space-y-8" data-testid="webchat-popup-form">
      <SettingsGroup title={t('group.basics')} footer={t(`kindHint.${draft.kind}`)}>
        {input('name', POPUP_LIMITS.name)}
        {row('kind', (id) => <OptionSelect id={id} value={draft.kind} disabled={locked} onValueChange={(kind) => onChange({ kind: kind as PopupKind })}
          options={POPUP_KINDS.map((kind) => ({ value: kind, label: t(`kind.${kind}`) }))} />)}
        {row('number', (id) => <OptionSelect id={id} value={draft.number} disabled={locked} placeholder={t('chooseNumber')}
          onValueChange={(value) => onChange({ number: value })} options={numbers.map((item) => ({ value: item.id, label: item.phone }))} />)}
      </SettingsGroup>
      <SettingsGroup title={t('group.card')}>
        {input('headline', POPUP_LIMITS.headline)}
        {area('body', POPUP_LIMITS.body, 3)}
        {draft.kind === 'coupon' && input('badge', POPUP_LIMITS.badge, t('badgeHint'))}
        {input('button', POPUP_LIMITS.button, undefined, tWidget('popupButton'))}
        {area('finePrint', POPUP_LIMITS.finePrint, 2)}
        <SettingsSwitchRow title={t('field.collectPhone')} description={t('collectPhoneHint')}
          control={<Switch checked={draft.collectPhone} disabled={locked} aria-label={t('field.collectPhone')}
            onCheckedChange={(collectPhone) => onChange({ collectPhone })} />} />
        <SettingsBlock><PopupPreview draft={draft} /></SettingsBlock>
      </SettingsGroup>
      <SettingsGroup title={t('group.whatsapp')} footer={t('replyHint')}>
        {input('message', POPUP_LIMITS.message, t('messageHint'))}
        {area('reply', POPUP_LIMITS.reply, 4)}
      </SettingsGroup>
      <SettingsGroup title={t('group.rules')} footer={tRules('pagesHint')}>
        {row('mode', (id) => <OptionSelect id={id} value={draft.mode} disabled={locked} onValueChange={(mode) => onChange({ mode: mode as PageMode })}
          options={(['all', 'only', 'except'] as const).map((mode) => ({ value: mode, label: tRules(`pageMode.${mode}`) }))} />)}
        {draft.mode !== 'all' && row('patterns', (id) => <Textarea id={id} rows={3} value={draft.patterns} disabled={locked} spellCheck={false}
          onChange={(event) => onChange({ patterns: event.target.value })} />, tRules('patternsHint', { max: MAX_PATTERNS }))}
        {draft.kind !== 'exit_intent' && row('devices', (id) => <OptionSelect id={id} value={draft.devices} disabled={locked}
          onValueChange={(devices) => onChange({ devices: devices as DeviceRule })}
          options={(['all', 'desktop', 'mobile'] as const).map((value) => ({ value, label: tRules(`device.${value}`) }))} />)}
        {(draft.kind === 'timed' || draft.kind === 'coupon') && numeric('seconds', SECONDS_MAX, true)}
        {(draft.kind === 'timed' || draft.kind === 'coupon') && numeric('scroll', 100, true)}
        {numeric('repeatDays', REPEAT_DAYS_MAX, false)}
      </SettingsGroup>
    </div>
  );
}

function PopupEditor({ widgetId, popup, numbers, onClose, onSaved }: {
  widgetId: string; popup: PopupRow | null; numbers: PopupNumber[]; onClose(): void; onSaved(popup: PopupRow): void;
}) {
  const t = useTranslations('Webchat.settings.popups');
  const tSettings = useTranslations('Webchat.settings');
  const tDefaults = useTranslations('Webchat.popups.defaults');
  const tErrors = useTranslations('Webchat.errors');
  const [draft, setDraft] = useState<PopupDraft>(() => popup ? draftOfPopup(popup) : draftOfPopup({
    name: '', kind: 'timed', enabled: false, whatsapp_config_id: numbers[0]?.id ?? '',
    content: { headline: tDefaults('headline'), body: '', button_label: tDefaults('button'), badge: '', fine_print: '', collect_phone: false },
    rules: { pages: { mode: 'all', patterns: [] }, devices: 'all', after_seconds: 5, scroll_percent: null, repeat_days: REPEAT_DAYS_DEFAULT },
    message_text: tDefaults('message'), reply_text: tDefaults('reply'),
  }));
  const [saving, setSaving] = useState(false);
  const input = popupOf(draft);

  const save = async () => {
    if (!input) return;
    setSaving(true);
    const result = await savePopup(authFetch, widgetId, popup?.id ?? null, input);
    setSaving(false);
    if (!result.ok) {
      toast.error(result.key === 'invalid_request' ? t('invalid') : tErrors(result.key));
      return;
    }
    toast.success(tSettings('saved'));
    onSaved(result.value);
  };

  return (
    <Sheet open onOpenChange={(open) => { if (!open && !saving) onClose(); }}>
      <SheetContent size="lg" className="w-full gap-6 overflow-y-auto p-4">
        <SheetHeader className="p-0 pr-8">
          <SheetTitle>{popup ? t('edit') : t('new')}</SheetTitle>
          <SheetDescription>{t('hint')}</SheetDescription>
        </SheetHeader>
        <PopupForm draft={draft} numbers={numbers} locked={saving} onChange={(next) => setDraft((current) => ({ ...current, ...next }))} />
        <SheetFooter className="flex-row flex-wrap items-center justify-end p-0">
          {!input && <p role="status" className="me-auto text-xs text-muted-foreground">{t('invalid')}</p>}
          <Button type="button" variant="outline" disabled={saving} onClick={onClose}>{tSettings('cancel')}</Button>
          <Button type="button" disabled={!input || saving} onClick={() => void save()}>
            {saving && <Loader2 className="size-4 animate-spin" aria-hidden />}{tSettings('save')}
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}

export function PopupLeads({ leads }: { leads: PopupLead[] }) {
  const t = useTranslations('Webchat.settings.popups');
  const format = useFormatter();
  if (!leads.length) return <p className="text-sm text-muted-foreground">{t('leadsEmpty')}</p>;
  return (
    <ul className="divide-y divide-border" data-testid="webchat-popup-leads">
      {leads.map((lead, index) => (
        <li key={index} className="space-y-0.5 py-3 text-sm">
          <p className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium text-foreground">{t(`leadStatus.${lead.status}`)}</span>
            <span className="text-xs text-muted-foreground">{format.dateTime(new Date(lead.created_at), { dateStyle: 'medium', timeStyle: 'short' })}</span>
          </p>
          {lead.page_path && <p className="text-xs break-all text-muted-foreground">{lead.page_path}</p>}
          {lead.typed_phone && <p className="text-xs text-muted-foreground">{t('typedPhone', { phone: lead.typed_phone })}</p>}
          {lead.contact_id && <AreaLink hide href={`/contacts/${lead.contact_id}`} className="text-xs text-primary hover:underline">{t('openContact')}</AreaLink>}
        </li>
      ))}
    </ul>
  );
}

function LeadsSheet({ widgetId, popup, onClose }: { widgetId: string; popup: PopupRow; onClose(): void }) {
  const t = useTranslations('Webchat.settings.popups');
  const [leads, setLeads] = useState<PopupLead[] | 'failed' | null>(null);
  useEffect(() => {
    let live = true;
    void loadPopupLeads(authFetch, widgetId, popup.id).then((result) => { if (live) setLeads(result.ok ? result.value : 'failed'); });
    return () => { live = false; };
  }, [widgetId, popup.id]);
  return (
    <Sheet open onOpenChange={(open) => { if (!open) onClose(); }}>
      <SheetContent size="md" className="w-full gap-4 overflow-y-auto p-4">
        <SheetHeader className="p-0 pr-8">
          <SheetTitle>{t('leadsTitle', { name: popup.name })}</SheetTitle>
          <SheetDescription>{t('leadsHint')}</SheetDescription>
        </SheetHeader>
        {leads === null ? <Loader2 className="size-5 animate-spin text-muted-foreground" aria-hidden />
          : leads === 'failed' ? <p role="alert" className="text-sm text-destructive">{t('loadFailed')}</p> : <PopupLeads leads={leads} />}
      </SheetContent>
    </Sheet>
  );
}

export function PopupList({ data, busy, onNew, onToggle, onEdit, onLeads, onDelete }: {
  data: PopupsPayload; busy: boolean; onNew(): void; onToggle(popup: PopupRow, on: boolean): void; onEdit(popup: PopupRow): void;
  onLeads(popup: PopupRow): void; onDelete(popup: PopupRow): void;
}) {
  const t = useTranslations('Webchat.settings.popups');
  return (
    <SettingsGroup title={t('title')} footer={t('hint')}>
      {data.popups.length === 0 && <SettingsBlock><p className="text-sm text-muted-foreground">{t('empty')}</p></SettingsBlock>}
      {data.popups.map((popup) => (
        <div key={popup.id} className={cn(SETTINGS_ROW_HAIRLINE, 'flex flex-wrap items-center gap-3 px-4 py-3')} data-testid="webchat-popup-row">
          <div className="min-w-0 flex-1 basis-48">
            <p className="text-sm font-medium [overflow-wrap:anywhere] text-foreground">{popup.name}</p>
            <p className="text-xs text-muted-foreground">{t(`kind.${popup.kind}`)} · {t('codes', { count: popup.stats.codes })} · {t('leadCount', { count: popup.stats.claimed })}</p>
          </div>
          <Button type="button" size="sm" variant="ghost" onClick={() => onLeads(popup)}>{t('leads')}</Button>
          <Button type="button" size="sm" variant="ghost" onClick={() => onEdit(popup)}>{t('editShort')}</Button>
          <Button type="button" size="sm" variant="ghost" className="text-destructive" disabled={busy} onClick={() => onDelete(popup)}>{t('delete')}</Button>
          <Switch checked={popup.enabled} disabled={busy} aria-label={t('enabledFor', { name: popup.name })} onCheckedChange={(on) => onToggle(popup, on)} />
        </div>
      ))}
      <SettingsBlock className="space-y-2">
        <Button type="button" size="sm" variant="outline" disabled={busy || !data.numbers.length || data.popups.length >= MAX_POPUPS_PER_WIDGET}
          onClick={onNew} data-testid="webchat-popup-new"><Plus className="size-4" aria-hidden />{t('new')}</Button>
        {!data.numbers.length && <p className="text-xs text-muted-foreground">{t('noNumbers')}</p>}
      </SettingsBlock>
    </SettingsGroup>
  );
}

export function PopupsTab({ widget, canEdit }: WidgetTabProps) {
  const t = useTranslations('Webchat.settings.popups');
  const tSettings = useTranslations('Webchat.settings');
  const tErrors = useTranslations('Webchat.errors');
  const confirm = useConfirm();
  const [data, setData] = useState<PopupsPayload | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<PopupRow | 'new' | null>(null);
  const [leadsOf, setLeadsOf] = useState<PopupRow | null>(null);

  useEffect(() => {
    if (!canEdit) return;
    let live = true;
    void loadPopups(authFetch, widget.id).then((result) => {
      if (!live) return;
      if (result.ok) setData(result.value);
      else setFailed(true);
    });
    return () => { live = false; };
  }, [widget.id, canEdit]);

  const put = (popup: PopupRow) => setData((current) => current && { ...current,
    popups: current.popups.some((item) => item.id === popup.id) ? current.popups.map((item) => (item.id === popup.id ? popup : item)) : [...current.popups, popup] });

  const toggle = async (popup: PopupRow, enabled: boolean) => {
    setBusy(true);
    const result = await savePopup(authFetch, widget.id, popup.id, { enabled });
    setBusy(false);
    if (result.ok) put(result.value);
    else toast.error(tErrors(result.key));
  };

  const remove = async (popup: PopupRow) => {
    setBusy(true);
    const result = await deletePopupWithConfirm(authFetch, widget.id, popup.id,
      () => confirm({ title: t('deleteConfirm', { name: popup.name }), body: t('deleteBody'), confirmLabel: t('delete'), destructive: true }));
    setBusy(false);
    if (result.status === 'failed') toast.error(tErrors(result.key));
    if (result.status === 'deleted') setData((current) => current && { ...current, popups: current.popups.filter((item) => item.id !== popup.id) });
  };

  return (
    <div data-testid="webchat-popups-tab" data-support-area="settings.webchat.popups">
      {!canEdit ? <p className="text-sm text-muted-foreground">{tSettings('adminOnly')}</p>
        : failed ? <p role="alert" className="text-sm text-destructive">{t('loadFailed')}</p>
          : !data ? <Loader2 className="size-5 animate-spin text-muted-foreground" aria-hidden />
            : <PopupList data={data} busy={busy} onNew={() => setEditing('new')} onToggle={(popup, on) => void toggle(popup, on)}
                onEdit={setEditing} onLeads={setLeadsOf} onDelete={(popup) => void remove(popup)} />}
      {editing && data && (
        <PopupEditor widgetId={widget.id} popup={editing === 'new' ? null : editing} numbers={data.numbers} onClose={() => setEditing(null)}
          onSaved={(popup) => { put(popup); setEditing(null); }} />
      )}
      {leadsOf && <LeadsSheet widgetId={widget.id} popup={leadsOf} onClose={() => setLeadsOf(null)} />}
    </div>
  );
}
