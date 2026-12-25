'use client';

// Settings › Inbox (v3.0-c): holidays, the own hours of a WhatsApp number or a team, and members' shifts
// (/api/inbox/hours). Renders nothing, its own #holidays wrapper included, while WORKING_HOURS_V2_ENABLED is off
// (the server answers 404). Every member can read it; only admins and owners change it (the routes check again).
import { useEffect, useMemo, useState } from 'react';
import { Loader2, Plus, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';

import { compactHours, WeeklyHoursEditor } from '@/components/appointments/hours-editor';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { OptionSelect } from '@/components/ui/option-select';
import { Switch } from '@/components/ui/switch';
import { authFetch } from '@/lib/auth/client';
import { useFormatter } from '@/lib/format/use-formatter';
import type { HolidayView, HoursOverride, HoursView, OverrideScope } from '@/lib/inbox/hours-settings';
import type { ShiftWeek, WorkingHours } from '@/lib/inbox/working-hours';
import type { AccountMember } from '@/types';
import { numberLabel, useWhatsAppNumbers } from '../numbers/use-whatsapp-numbers';
import { SETTINGS_ROW_HAIRLINE, SettingsBlock, SettingsGroup } from '../settings-row';

const ENDPOINT = '/api/inbox/hours';
type Named = { id: string; name: string };

/** null while the switch is off (404), and when the answer is unknown: the card then stays hidden. */
export async function loadHours(): Promise<HoursView | null> {
  try {
    const res = await authFetch(ENDPOINT, { cache: 'no-store' });
    return res.ok ? ((await res.json()) as HoursView) : null;
  } catch {
    return null;
  }
}

/** One write; throws with the server's message ('' when it gave none). */
export async function sendHours<T>(path: 'holidays' | 'overrides' | 'shifts', method: 'POST' | 'PUT' | 'DELETE', body: unknown): Promise<T> {
  const res = await authFetch(`${ENDPOINT}/${path}`, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const json = (await res.json().catch(() => ({}))) as { error?: unknown };
  if (!res.ok) throw new Error(typeof json.error === 'string' ? json.error : '');
  return json as T;
}

async function readList<T>(url: string, key: string): Promise<T[]> {
  const res = await authFetch(url, { cache: 'no-store' }).catch(() => null);
  const body = res?.ok ? ((await res.json().catch(() => null)) as Record<string, T[]> | null) : null;
  return body?.[key] ?? [];
}

/** Runs a save: busy while it runs, a toast with the outcome. */
function useSaver() {
  const t = useTranslations('Settings.hoursExceptions');
  const [saving, setSaving] = useState(false);
  const run = async (work: () => Promise<void>) => {
    setSaving(true);
    try {
      await work();
      toast.success(t('saved'));
    } catch (error) {
      toast.error((error instanceof Error && error.message) || t('saveFailed'));
    } finally {
      setSaving(false);
    }
  };
  return { saving, run };
}

export function HoursExceptionsCard({ canEdit }: { canEdit: boolean }) {
  const [view, setView] = useState<HoursView | null>(null);
  useEffect(() => {
    let live = true;
    void loadHours().then((loaded) => { if (live) setView(loaded); });
    return () => { live = false; };
  }, []);
  if (!view) return null;
  return (
    <div id="holidays" className="scroll-mt-4 space-y-6">
      <HolidaysGroup canEdit={canEdit} holidays={view.holidays} onChange={(holidays) => setView((v) => v && { ...v, holidays })} />
      <ScopeHours canEdit={canEdit} overrides={view.overrides} onChange={(overrides) => setView((v) => v && { ...v, overrides })} />
      <Shifts canEdit={canEdit} shifts={view.shifts} onChange={(shifts) => setView((v) => v && { ...v, shifts })} />
    </div>
  );
}

export function HolidaysGroup({ canEdit, holidays, onChange }: {
  canEdit: boolean; holidays: HolidayView[]; onChange: (holidays: HolidayView[]) => void;
}) {
  const t = useTranslations('Settings.hoursExceptions');
  const format = useFormatter();
  const { saving, run } = useSaver();
  const [name, setName] = useState('');
  const [date, setDate] = useState('');
  const [yearly, setYearly] = useState(false);
  // A calendar day, not an instant: shown as written in every time zone.
  const day = (h: HolidayView) => format.dateTime(new Date(`${h.date}T00:00:00Z`),
    { day: 'numeric', month: 'long', timeZone: 'UTC', ...(h.yearly ? {} : { year: 'numeric' }) });

  const add = () => run(async () => {
    const { holiday } = await sendHours<{ holiday: HolidayView }>('holidays', 'POST', { name, date, yearly });
    onChange([...holidays, holiday].sort((a, b) => a.date.localeCompare(b.date)));
    setName('');
    setDate('');
    setYearly(false);
  });
  const remove = (id: string) => run(async () => {
    await sendHours('holidays', 'DELETE', { id });
    onChange(holidays.filter((h) => h.id !== id));
  });

  return (
    <SettingsGroup title={t('holidaysTitle')} footer={t('holidaysHelp')}>
      {holidays.length === 0 && <SettingsBlock><p className="text-sm text-muted-foreground">{t('noHolidays')}</p></SettingsBlock>}
      {holidays.map((h) => (
        <div key={h.id} className={`${SETTINGS_ROW_HAIRLINE} flex min-h-11 items-center gap-3 px-4 py-2`}>
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium text-foreground">{h.name}</p>
            <p className="text-xs text-muted-foreground">{day(h)}</p>
          </div>
          {h.yearly && <Badge variant="secondary">{t('everyYear')}</Badge>}
          {canEdit && (
            <Button type="button" variant="ghost" size="icon" className="size-11 text-destructive sm:size-9" disabled={saving}
              aria-label={t('removeHoliday', { name: h.name })} onClick={() => void remove(h.id)}>
              <Trash2 className="size-3.5" />
            </Button>
          )}
        </div>
      ))}
      {canEdit && (
        <div className={`${SETTINGS_ROW_HAIRLINE} flex flex-wrap items-center gap-3 px-4 py-3`}>
          <Input className="min-w-40 flex-1 bg-muted" aria-label={t('holidayName')} placeholder={t('holidayName')} maxLength={80}
            value={name} disabled={saving} onChange={(e) => setName(e.target.value)} />
          <Input type="date" className="w-40 bg-muted" aria-label={t('holidayDate')} value={date} disabled={saving}
            onChange={(e) => setDate(e.target.value)} />
          <Label className="flex min-h-11 items-center gap-2 text-sm font-normal sm:min-h-9">
            <Switch checked={yearly} disabled={saving} onCheckedChange={setYearly} aria-label={t('everyYear')} />
            {t('everyYear')}
          </Label>
          <Button type="button" className="min-h-11 sm:min-h-9" disabled={saving || !name.trim() || !date} onClick={() => void add()}>
            {saving ? <Loader2 className="size-3.5 animate-spin" /> : <Plus className="size-3.5" />} {t('add')}
          </Button>
        </div>
      )}
    </SettingsGroup>
  );
}

function ScopeHours({ canEdit, overrides, onChange }: {
  canEdit: boolean; overrides: HoursOverride[]; onChange: (overrides: HoursOverride[]) => void;
}) {
  const t = useTranslations('Settings.hoursExceptions');
  const tNumbers = useTranslations('whatsappNumbers');
  const { numbers } = useWhatsAppNumbers();
  const [teams, setTeams] = useState<Named[]>([]);
  const [selected, setSelected] = useState('');
  useEffect(() => {
    let live = true;
    void readList<Named>('/api/teams', 'teams').then((list) => { if (live) setTeams(list); });
    return () => { live = false; };
  }, []);
  const isSet = (scope: OverrideScope, id: string) => overrides.some((o) => o.scope === scope && o.id === id);
  const label = (scope: OverrideScope, id: string, name: string) => (isSet(scope, id) ? t('hasOwnHours', { name }) : name);
  const options = [
    ...numbers.filter((n) => !n.removed || isSet('number', n.id))
      .map((n) => ({ value: `number:${n.id}`, label: label('number', n.id, numberLabel(n, tNumbers)), group: t('numbers') })),
    ...teams.map((team) => ({ value: `team:${team.id}`, label: label('team', team.id, team.name), group: t('teams') })),
  ];
  if (!options.length) return null;
  const [scope, id] = selected.split(':') as [OverrideScope, string];
  const own = overrides.find((o) => o.scope === scope && o.id === id);
  return (
    <SettingsGroup title={t('scopeTitle')} footer={t('scopeHelp')}>
      <SettingsBlock>
        <OptionSelect value={selected} onValueChange={setSelected} options={options} placeholder={t('scopePick')} aria-label={t('scopePick')} />
      </SettingsBlock>
      {id && (
        <WeekForm key={`${selected}:${JSON.stringify(own?.week ?? null)}`} canEdit={canEdit} initial={own?.week ?? {}}
          note={own ? null : t('usesWorkspace')} resetLabel={own ? t('useWorkspace') : null} needsDay
          onSave={async (week) => onChange((await sendHours<{ overrides: HoursOverride[] }>('overrides', 'PUT', { scope, id, week })).overrides)} />
      )}
    </SettingsGroup>
  );
}

function Shifts({ canEdit, shifts, onChange }: {
  canEdit: boolean; shifts: Record<string, ShiftWeek>; onChange: (shifts: Record<string, ShiftWeek>) => void;
}) {
  const t = useTranslations('Settings.hoursExceptions');
  const [members, setMembers] = useState<AccountMember[]>([]);
  const [selected, setSelected] = useState('');
  useEffect(() => {
    let live = true;
    void readList<AccountMember>('/api/account/members', 'members').then((list) => { if (live) setMembers(list); });
    return () => { live = false; };
  }, []);
  // Viewers never receive chats, so they have no shifts.
  const options = useMemo(() => members.filter((m) => m.role !== 'viewer' || shifts[m.user_id]).map((m) => {
    const name = m.full_name || m.email || m.user_id;
    return { value: m.user_id, label: shifts[m.user_id] ? t('hasShifts', { name }) : name };
  }), [members, shifts, t]);
  if (!options.length) return null;
  const own = shifts[selected];
  return (
    <SettingsGroup title={t('shiftsTitle')} footer={t('shiftsHelp')}>
      <SettingsBlock>
        <OptionSelect value={selected} onValueChange={setSelected} options={options} placeholder={t('memberPick')} aria-label={t('memberPick')} />
      </SettingsBlock>
      {selected && (
        <WeekForm key={`${selected}:${JSON.stringify(own ?? null)}`} canEdit={canEdit} initial={own ?? {}}
          note={own ? null : t('alwaysOnShift')} resetLabel={own ? t('clearShifts') : null}
          onSave={async (week) => {
            const saved = (await sendHours<{ shifts: ShiftWeek }>('shifts', 'PUT', { user_id: selected, week: week ?? {} })).shifts;
            const next = { ...shifts };
            if (Object.keys(saved).length) next[selected] = saved;
            else delete next[selected];
            onChange(next);
          }} />
      )}
    </SettingsGroup>
  );
}

/** A week with Save, and the button that goes back to having none (onSave(null)). */
function WeekForm({ canEdit, initial, note, resetLabel, needsDay = false, onSave }: {
  canEdit: boolean; initial: WorkingHours; note: string | null; resetLabel: string | null; needsDay?: boolean;
  onSave: (week: WorkingHours | null) => Promise<void>;
}) {
  const t = useTranslations('Settings.hoursExceptions');
  const { saving, run } = useSaver();
  const [week, setWeek] = useState<WorkingHours>(initial);
  const compact = compactHours(week);
  return (
    <SettingsBlock className="space-y-3">
      {note && <p className="text-xs text-muted-foreground">{note}</p>}
      <WeeklyHoursEditor hours={week} onChange={setWeek} disabled={!canEdit || saving} />
      {canEdit && (
        <div className="flex flex-wrap justify-end gap-2">
          {resetLabel && (
            <Button type="button" variant="outline" className="min-h-11 sm:min-h-9" disabled={saving} onClick={() => void run(() => onSave(null))}>
              {resetLabel}
            </Button>
          )}
          <Button type="button" className="min-h-11 sm:min-h-9" disabled={saving || (needsDay && !Object.keys(compact).length)}
            onClick={() => void run(() => onSave(compact))}>
            {saving && <Loader2 className="size-3.5 animate-spin" />} {t('save')}
          </Button>
        </div>
      )}
    </SettingsBlock>
  );
}
