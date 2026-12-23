'use client';

/**
 * Settings › Workspace: the workspace name, time zone, default language and
 * region format, and its working hours with "Copy Monday to weekdays". One draft for the
 * whole section, saved from the shared Unsaved changes bar.
 *
 * Storage is reused, never duplicated: name, default language and region format live on the
 * workspace (PUT /api/account/workspace); time zone and working hours are the
 * inbox settings Inbox › Working hours also edits (PUT /api/inbox/settings,
 * sending only that card's own fields). Everyone reads; owners and admins save.
 * The workspace link name (/w/<slug>) is saved with the name; changing it breaks the old link.
 */
import { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useLocale, useTranslations } from 'next-intl';
import { Copy, Plus, Trash2 } from 'lucide-react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { InlineError } from '@/components/ui/inline-error';
import { PageLoading } from '@/components/ui/page-loading';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { authFetch } from '@/lib/auth/client';
import { regionExample, regionLabel, type RegionFormat } from '@/lib/format/region';
import { normalizeSlug, slugProblem, suggestWorkspaceSlug } from '@/lib/account/slug';
import { syncLocale } from '@/lib/i18n/locale-client';
import { APP_LOCALES, baseLocale, DAILY_ONLY_LOCALES, type AppLocale } from '@/lib/i18n/locales';
import type { WorkspaceInboxSettings } from '@/lib/inbox/inbox-settings';
import { MAX_RANGES_PER_DAY, WEEKDAYS, type TimeRange, type Weekday, type WorkingHours } from '@/lib/inbox/working-hours';
import { workingHoursBody } from './inbox/working-hours-card';
import { SettingsPanelHead } from './settings-panel-head';
import { SETTINGS_ROW_HAIRLINE, SettingsGroup, SettingsRow } from './settings-row';
import { useReloadWhenSaved, useSettingsDraft } from './settings-draft';
import { TimeZonePicker } from './time-zone-picker';

interface Draft {
  name: string;
  /** The link name; '' only for a workspace from before link names that has none yet. */
  slug: string;
  default_language: AppLocale | null;
  region_format: RegionFormat | null;
  timezone: string;
  working_hours: WorkingHours;
}

const DEFAULT_RANGE: TimeRange = { start: '09:00', end: '18:00' };
/** The language menu's "not set" choice (null). */
const UNSET = '__unset__';

const sameDraft = (a: Draft | null, b: Draft | null) => JSON.stringify(a) === JSON.stringify(b);

/** Copy Monday's ranges to Tuesday through Friday (pure). */
export function copyMondayToWeekdays(hours: WorkingHours): WorkingHours {
  const monday = hours.mon ?? [];
  return { ...hours, tue: monday.map((r) => ({ ...r })), wed: monday.map((r) => ({ ...r })), thu: monday.map((r) => ({ ...r })), fri: monday.map((r) => ({ ...r })) };
}

/** A typed name; the link name follows it until the link field itself is edited (pure). */
export function withName(draft: Draft, name: string, linkEdited: boolean): Draft {
  return { ...draft, name, slug: linkEdited || !name.trim() ? draft.slug : suggestWorkspaceSlug(name) };
}

type FieldError = 'nameRequired' | 'closeAfterOpen' | 'slugInvalid' | 'slugReserved' | 'slugTaken';

/** Field errors keyed by "name", "slug" (only when it differs from the saved one) or "<day>.<index>" (pure). */
export function workspaceErrors(draft: Draft, savedSlug = ''): Record<string, FieldError> {
  const errors: Record<string, FieldError> = {};
  if (!draft.name.trim()) errors.name = 'nameRequired';
  const slug = normalizeSlug(draft.slug) ?? '';
  if (slug !== savedSlug) {
    const problem = slugProblem(slug);
    if (problem) errors.slug = problem === 'reserved_slug' ? 'slugReserved' : 'slugInvalid';
  }
  for (const day of WEEKDAYS)
    (draft.working_hours[day] ?? []).forEach((range, i) => {
      if (!range.start || !range.end || range.start >= range.end) errors[`${day}.${i}`] = 'closeAfterOpen';
    });
  return errors;
}

/** The PUT body of the time zone and hours. The away reply mode is the working hours card's: left out, the stored one is kept. */
export function workspaceHoursBody(inbox: WorkspaceInboxSettings, draft: Pick<Draft, 'timezone' | 'working_hours'>): Record<string, unknown> {
  const body: Record<string, unknown> = {
    ...workingHoursBody(inbox),
    timezone: draft.timezone.trim(),
    working_hours: Object.fromEntries(WEEKDAYS.map((d) => [d, draft.working_hours[d] ?? []])),
  };
  delete body.away_reply_mode;
  return body;
}

export function WorkspaceSection() {
  const t = useTranslations('SettingsRedesign.workspace');
  const tHours = useTranslations('Settings.workingHours');
  const tDay = useTranslations('Weekdays');
  const tSettings = useTranslations('SettingsRedesign');
  const tLang = useTranslations('SettingsRedesign.languages');
  const router = useRouter();
  const shownLocale = useLocale();
  const reloadWhenSaved = useReloadWhenSaved();
  const { setTimeZone: followTimeZone } = useWorkspaceTime();

  const [inbox, setInbox] = useState<WorkspaceInboxSettings | null>(null);
  const [saved, setSaved] = useState<Draft | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [canEdit, setCanEdit] = useState(false);
  const [languages, setLanguages] = useState<readonly AppLocale[]>(APP_LOCALES);
  // Empty while region formats are switched off: the row is not shown.
  const [regions, setRegions] = useState<readonly RegionFormat[]>([]);
  const [loadFailed, setLoadFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [showErrors, setShowErrors] = useState(false);
  // A refusal only the server can make (another workspace has the link name), shown on the field.
  const [slugTaken, setSlugTaken] = useState(false);
  // Once the link field is typed in, the link stops following the name (until saved or discarded).
  const [linkEdited, setLinkEdited] = useState(false);

  useEffect(() => {
    let live = true;
    Promise.all([
      authFetch('/api/account/workspace', { cache: 'no-store' }).then((r) => { if (!r.ok) throw new Error(); return r.json(); }),
      authFetch('/api/inbox/settings', { cache: 'no-store' }).then((r) => { if (!r.ok) throw new Error(); return r.json(); }),
    ])
      .then(([ws, ib]: [{ workspace: { name: string; default_language: AppLocale | null; region_format?: RegionFormat | null; slug: string | null }; can_edit: boolean; languages: AppLocale[]; regions?: RegionFormat[] }, { settings: WorkspaceInboxSettings }]) => {
        if (!live) return;
        const next: Draft = {
          name: ws.workspace.name,
          slug: ws.workspace.slug ?? '',
          default_language: ws.workspace.default_language,
          region_format: ws.workspace.region_format ?? null,
          timezone: ib.settings.timezone,
          working_hours: ib.settings.working_hours ?? {},
        };
        setInbox(ib.settings);
        setSaved(next);
        setDraft(next);
        setCanEdit(ws.can_edit);
        setLanguages(ws.languages ?? APP_LOCALES);
        setRegions(ws.regions ?? []);
      })
      .catch(() => { if (live) setLoadFailed(true); });
    return () => { live = false; };
  }, []);

  const errors: Record<string, FieldError> = draft ? workspaceErrors(draft, saved?.slug) : {};
  if (slugTaken && !errors.slug) errors.slug = 'slugTaken';
  const dirty = canEdit && !sameDraft(draft, saved);

  const save = useCallback(async () => {
    if (!draft || !saved || !inbox) return false;
    if (Object.keys(workspaceErrors(draft, saved.slug)).length) {
      setShowErrors(true);
      toast.error(t('checkFields'));
      return false;
    }
    setSaving(true);
    try {
      const slug = normalizeSlug(draft.slug) ?? '';
      const slugChanged = slug !== saved.slug;
      const regionChanged = draft.region_format !== saved.region_format;
      const workspaceChanged = draft.name.trim() !== saved.name || draft.default_language !== saved.default_language || regionChanged || slugChanged;
      const hoursChanged = draft.timezone !== saved.timezone || JSON.stringify(draft.working_hours) !== JSON.stringify(saved.working_hours);
      let next = { ...saved };
      if (workspaceChanged) {
        const res = await authFetch('/api/account/workspace', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: draft.name.trim(),
            // Only when changed: a stored language this deployment no longer offers reads as null, and must survive a rename.
            ...(draft.default_language !== saved.default_language ? { default_language: draft.default_language } : {}),
            ...(regionChanged ? { region_format: draft.region_format } : {}),
            ...(slugChanged ? { slug } : {}),
          }),
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) {
          if (body.code === 'slug_taken') {
            setSlugTaken(true);
            setShowErrors(true);
            throw new Error(t('errors.slugTaken'));
          }
          throw new Error(body.code === 'invalid_slug' ? t('errors.slugInvalid') : body.code === 'reserved_slug' ? t('errors.slugReserved') : t('saveFailed'));
        }
        next = { ...next, name: body.workspace.name, slug: body.workspace.slug ?? '', default_language: body.workspace.default_language, region_format: body.workspace.region_format ?? null };
      }
      if (hoursChanged) {
        const res = await authFetch('/api/inbox/settings', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(workspaceHoursBody(inbox, draft)),
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(typeof body.error === 'string' ? body.error : t('saveFailed'));
        setInbox(body.settings);
        followTimeZone(body.settings.timezone);
        next = { ...next, timezone: body.settings.timezone, working_hours: body.settings.working_hours ?? {} };
      }
      setSaved(next);
      setDraft(next);
      setShowErrors(false);
      setLinkEdited(false);
      toast.success(t('saved'));
      if (draft.default_language !== saved.default_language || regionChanged) {
        const locale = await syncLocale();
        if (locale?.region_changed) reloadWhenSaved();
        else if (locale && locale.effective !== baseLocale(shownLocale)) router.refresh();
      }
      return true;
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t('saveFailed'));
      return false;
    } finally {
      setSaving(false);
    }
  }, [draft, saved, inbox, router, t, shownLocale, followTimeZone, reloadWhenSaved]);

  const discard = useCallback(() => {
    setDraft(saved);
    setSlugTaken(false);
    setLinkEdited(false);
    setShowErrors(false);
  }, [saved]);

  useSettingsDraft('workspace', { dirty, saving, save, discard });

  const setDay = (day: Weekday, ranges: TimeRange[]) =>
    setDraft((d) => (d ? { ...d, working_hours: { ...d.working_hours, [day]: ranges } } : d));
  const err = (key: string) => (showErrors && errors[key] ? t(`errors.${errors[key]}`) : null);
  const editable = canEdit && !saving;
  const origin = typeof window === 'undefined' ? '' : window.location.origin;
  const copyLink = async () => {
    if (!saved?.slug) return;
    try {
      await navigator.clipboard.writeText(`${origin}/w/${saved.slug}`);
      toast.success(t('linkCopied'));
    } catch {
      toast.error(t('saveFailed'));
    }
  };

  return (
    <section className="max-w-3xl animate-in fade-in-50 duration-200" data-support-area="settings.workspace">
      <SettingsPanelHead title={t('title')} description={t('description')} />
      {loadFailed ? (
        <InlineError message={t('loadFailed')} />
      ) : !draft ? (
        <PageLoading rows={4} />
      ) : (
        <div className="space-y-8">
          <SettingsGroup footer={!canEdit ? t('adminsOnly') : undefined}>
            <SettingsRow label={t('name')} hint={t('nameHint')} htmlFor="workspace-name" error={err('name')} errorId="workspace-name-error">
              <Input
                id="workspace-name"
                value={draft.name}
                maxLength={80}
                disabled={!editable}
                aria-invalid={Boolean(err('name'))}
                aria-describedby={err('name') ? 'workspace-name-error' : undefined}
                onChange={(e) => { setSlugTaken(false); setDraft(withName(draft, e.target.value, linkEdited)); }}
                className="bg-muted sm:max-w-xs"
              />
            </SettingsRow>
            <SettingsRow label={t('link')} hint={t('linkHint')} htmlFor="workspace-slug" error={err('slug')} errorId="workspace-slug-error">
              <div className="space-y-1.5 sm:max-w-md">
                <p className="truncate text-xs text-muted-foreground">{origin}/w/</p>
                <div className="flex items-center gap-2">
                  <Input
                    id="workspace-slug"
                    value={draft.slug}
                    maxLength={32}
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    disabled={!editable}
                    aria-invalid={Boolean(err('slug'))}
                    aria-describedby={err('slug') ? 'workspace-slug-error' : undefined}
                    onChange={(e) => { setSlugTaken(false); setLinkEdited(true); setDraft({ ...draft, slug: e.target.value }); }}
                    className="min-w-0 bg-muted"
                  />
                  {saved?.slug ? (
                    <Button type="button" variant="ghost" size="icon-sm" onClick={copyLink} aria-label={t('copyLink')} title={t('copyLink')}>
                      <Copy className="size-3.5" />
                    </Button>
                  ) : null}
                </div>
                {canEdit && <p className="text-xs text-muted-foreground">{t('linkNote')}</p>}
              </div>
            </SettingsRow>
            <SettingsRow label={tHours('timezone')} hint={t('timezoneHint')} htmlFor="workspace-timezone">
              <TimeZonePicker
                id="workspace-timezone"
                value={draft.timezone}
                disabled={!editable}
                onChange={(timezone) => setDraft({ ...draft, timezone })}
              />
            </SettingsRow>
            <SettingsRow label={t('language')} hint={t('languageHint')} htmlFor="workspace-language">
              <div className="space-y-1.5 sm:max-w-xs">
                <Select
                  value={draft.default_language ?? UNSET}
                  disabled={!editable}
                  onValueChange={(v) => setDraft({ ...draft, default_language: (!v || v === UNSET ? null : v) as AppLocale | null })}
                >
                  <SelectTrigger id="workspace-language" className="min-h-11 w-full bg-muted sm:min-h-9">
                    <SelectValue>{(v: string) => (v === UNSET ? t('languageUnset') : tLang(v as AppLocale))}</SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={UNSET}>{t('languageUnset')}</SelectItem>
                    {languages.map((code) => <SelectItem key={code} value={code}>{tLang(code)}</SelectItem>)}
                  </SelectContent>
                </Select>
                {draft.default_language && DAILY_ONLY_LOCALES.includes(draft.default_language) && <p className="text-xs text-muted-foreground">{tSettings('languagePartialHint')}</p>}
              </div>
            </SettingsRow>
            {regions.length > 0 && (
              <SettingsRow label={t('regionFormat')} hint={t('regionFormatHint')} htmlFor="workspace-region">
                <div className="space-y-1.5 sm:max-w-xs">
                  <Select
                    value={draft.region_format ?? UNSET}
                    disabled={!editable}
                    onValueChange={(v) => setDraft({ ...draft, region_format: (!v || v === UNSET ? null : v) as RegionFormat | null })}
                  >
                    <SelectTrigger id="workspace-region" className="min-h-11 w-full bg-muted sm:min-h-9">
                      <SelectValue>{(v: string) => (v === UNSET ? t('regionFormatUnset') : regionLabel(v as RegionFormat, shownLocale))}</SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={UNSET}>{t('regionFormatUnset')}</SelectItem>
                      {regions.map((tag) => <SelectItem key={tag} value={tag}>{regionLabel(tag, shownLocale)}</SelectItem>)}
                    </SelectContent>
                  </Select>
                  {draft.region_format && <p className="text-xs text-muted-foreground">{regionExample(draft.region_format)}</p>}
                </div>
              </SettingsRow>
            )}
          </SettingsGroup>

          <SettingsGroup
            title={tHours('hours')}
            footer={t('hoursHint')}
            action={canEdit ? (
              <Button type="button" variant="ghost" size="sm" disabled={!editable}
                onClick={() => { setDraft({ ...draft, working_hours: copyMondayToWeekdays(draft.working_hours) }); toast.success(t('copied')); }}>
                <Copy className="size-3.5" /> {t('copyMonday')}
              </Button>
            ) : undefined}
          >
              {WEEKDAYS.map((day) => {
                const ranges = draft.working_hours[day] ?? [];
                return (
                  <div key={day} className={`${SETTINGS_ROW_HAIRLINE} flex min-h-11 flex-col gap-2 px-4 py-3 sm:flex-row sm:items-start sm:gap-4`}>
                    <label className="flex w-40 shrink-0 items-center gap-3 text-sm font-medium text-foreground sm:pt-1.5">
                      <Switch
                        checked={ranges.length > 0}
                        disabled={!editable}
                        onCheckedChange={(open) => setDay(day, open ? [DEFAULT_RANGE] : [])}
                        aria-label={tHours('openOn', { day: tDay(day) })}
                      />
                      {tDay(day)}
                    </label>
                    <div className="min-w-0 flex-1 space-y-2">
                      {ranges.length === 0 && <p className="py-1.5 text-sm text-muted-foreground">{tHours('closed')}</p>}
                      {ranges.map((range, i) => (
                        <div key={i}>
                          <div className="flex flex-wrap items-center gap-2">
                            <Input type="time" aria-label={tHours('opensAt', { day: tDay(day) })} value={range.start} disabled={!editable}
                              onChange={(e) => setDay(day, ranges.map((r, j) => (j === i ? { ...r, start: e.target.value } : r)))}
                              className="w-32 bg-muted" />
                            <span className="text-xs text-muted-foreground">{tHours('to')}</span>
                            <Input type="time" aria-label={tHours('closesAt', { day: tDay(day) })}
                              aria-invalid={Boolean(err(`${day}.${i}`))}
                              value={range.end === '24:00' ? '23:59' : range.end} disabled={!editable}
                              onChange={(e) => setDay(day, ranges.map((r, j) => (j === i ? { ...r, end: e.target.value === '23:59' ? '24:00' : e.target.value } : r)))}
                              className="w-32 bg-muted" />
                            {editable && (
                              <Button type="button" variant="ghost" size="icon-sm" aria-label={tHours('removeRange')}
                                onClick={() => setDay(day, ranges.filter((_, j) => j !== i))}>
                                <Trash2 className="size-3.5" />
                              </Button>
                            )}
                          </div>
                          {err(`${day}.${i}`) && <p role="alert" className="mt-1 text-xs text-destructive">{err(`${day}.${i}`)}</p>}
                        </div>
                      ))}
                      {editable && ranges.length > 0 && ranges.length < MAX_RANGES_PER_DAY && ranges[ranges.length - 1].end < '23:59' && (
                        <Button type="button" variant="ghost" size="sm"
                          onClick={() => setDay(day, [...ranges, { start: ranges[ranges.length - 1].end, end: '24:00' }])}>
                          <Plus className="size-3.5" /> {tHours('addRange')}
                        </Button>
                      )}
                    </div>
                  </div>
                );
              })}
          </SettingsGroup>
        </div>
      )}
    </section>
  );
}
