'use client';

/**
 * Settings › General: the workspace name, link, time zone and default language,
 * one draft saved from the shared Unsaved changes bar. Working hours are the
 * same saved setting as Inbox rules › Working hours, so they are edited there
 * only and this page links to it. The default currency is a row here too (deals-settings.tsx; ?tab=deals lands on it).
 * Then Add another workspace, the owner's email check behind Advanced, and Leave / Delete workspace last.
 *
 * Storage is reused, never duplicated: name and default language live on the
 * workspace (PUT /api/account/workspace); time zone is an inbox setting
 * (PUT /api/inbox/settings, sending only the working-hours card's own fields).
 * Everyone reads; owners and admins save. A custom role (v3.2-a) can have one of the two closed: the zone and hours
 * then follow its chats level, and without chats the zone is only shown.
 * The workspace link name (/w/<slug>) is saved with the name; changing it breaks the old link.
 */
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useLocale, useTranslations } from 'next-intl';
import { Building2, Globe, TriangleAlert } from 'lucide-react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { Input } from '@/components/ui/input';
import { InlineError } from '@/components/ui/inline-error';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { formatDate } from '@/lib/format/date';
import { useAuth } from '@/hooks/use-auth';
import { AreaScope, useAreaAccess } from '@/hooks/use-area';
import { useCan } from '@/hooks/use-can';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { authFetch } from '@/lib/auth/client';
import { regionExample, regionLabel, type RegionFormat } from '@/lib/format/region';
import { normalizeSlug, slugProblem, suggestWorkspaceSlug } from '@/lib/account/slug';
import { syncLocale } from '@/lib/i18n/locale-client';
import { APP_LOCALES, baseLocale, DAILY_ONLY_LOCALES, type AppLocale } from '@/lib/i18n/locales';
import type { WorkspaceInboxSettings } from '@/lib/inbox/inbox-settings';
import { WEEKDAYS, type Weekday, type WorkingHours } from '@/lib/inbox/working-hours';
import { AddWorkspaceCard } from './add-workspace-card';
import { CurrencyRow } from './deals-settings';
import { EmailTestCard } from './email-test-card';
import { workingHoursBody } from './inbox/working-hours-card';
import { SettingsPanelHead } from './settings-panel-head';
import { SettingsAdvanced, SettingsGroup, SettingsLoading, SettingsRow } from './settings-row';
import { SettingsHero } from './settings-hero';
import { CopyValue } from './numbers/number-summary-card';
import { useReloadWhenSaved, useSettingsDraft, useUnsavedSections } from './settings-draft';
import { TimeZonePicker } from './time-zone-picker';
import { WorkspaceActions } from './workspace-actions';

interface Draft {
  name: string;
  /** The link name; '' only for a workspace from before link names that has none yet. */
  slug: string;
  default_language: AppLocale | null;
  region_format: RegionFormat | null;
  timezone: string;
  working_hours: WorkingHours;
}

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

type GeneralAnswer = { workspace: { name: string; default_language: AppLocale | null; region_format?: RegionFormat | null; slug: string | null }; can_edit: boolean; languages: AppLocale[]; regions?: RegionFormat[] };

/** The workspace, and the inbox settings with its zone and hours: null when a custom role has chats closed. */
export function loadGeneral(readsInbox: boolean): Promise<[GeneralAnswer, { settings: WorkspaceInboxSettings } | null]> {
  const read = async (url: string) => {
    const res = await authFetch(url, { cache: 'no-store' });
    if (!res.ok) throw new Error();
    return res.json();
  };
  return Promise.all([read('/api/account/workspace'), readsInbox ? read('/api/inbox/settings') : null]);
}

/** The workspace's time of day and today's open hours, for the card at the top. Ticks once a minute. */
function useNowIn(timeZone: string | undefined) {
  const locale = useLocale();
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(timer);
  }, []);
  if (!timeZone) return null;
  return {
    time: formatDate(now, { style: 'time', locale, timeZone }),
    day: new Intl.DateTimeFormat('en-US', { weekday: 'short', timeZone }).format(now).toLowerCase() as Weekday,
  };
}

export function WorkspaceSection({ focus }: { focus?: 'currency' } = {}) {
  const t = useTranslations('SettingsRedesign.workspace');
  const tHours = useTranslations('Settings.workingHours');
  const tSettings = useTranslations('SettingsRedesign');
  const tLang = useTranslations('SettingsRedesign.languages');
  const tLeave = useTranslations('SettingsRedesign.saveBar');
  const { accountRole, access } = useAuth();
  const confirm = useConfirm();
  const router = useRouter();
  const shownLocale = useLocale();
  const reloadWhenSaved = useReloadWhenSaved();
  const { timeZone: appZone, setTimeZone: followTimeZone } = useWorkspaceTime();
  // Asks only where a custom role closed chats: everyone else reads both parts, as before.
  const readsInbox = !useAreaAccess().isClosed('chats');
  const editsInbox = useCan('edit-settings', 'chats');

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
    loadGeneral(readsInbox)
      .then(([ws, ib]) => {
        if (!live) return;
        const next: Draft = {
          name: ws.workspace.name,
          slug: ws.workspace.slug ?? '',
          default_language: ws.workspace.default_language,
          region_format: ws.workspace.region_format ?? null,
          timezone: ib?.settings.timezone ?? '',
          working_hours: ib?.settings.working_hours ?? {},
        };
        setInbox(ib?.settings ?? null);
        setSaved(next);
        setDraft(next);
        setCanEdit(ws.can_edit);
        setLanguages(ws.languages ?? APP_LOCALES);
        setRegions(ws.regions ?? []);
      })
      .catch(() => { if (live) setLoadFailed(true); });
    return () => { live = false; };
  }, [readsInbox]);

  // The old Currency page's link opens this page at the currency row.
  const loaded = draft !== null;
  useEffect(() => {
    if (focus && loaded) document.getElementById(focus)?.scrollIntoView({ block: 'center' });
  }, [focus, loaded]);

  const errors: Record<string, FieldError> = draft ? workspaceErrors(draft, saved?.slug) : {};
  if (slugTaken && !errors.slug) errors.slug = 'slugTaken';
  // The zone is an inbox setting: with a custom role its own level decides, whatever the level for the rest.
  const canEditZone = access ? !!inbox && editsInbox : canEdit;
  const dirty = (canEdit || canEditZone) && !sameDraft(draft, saved);

  const save = useCallback(async () => {
    if (!draft || !saved) return false;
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
      if (inbox && hoursChanged) {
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

  const unsaved = useUnsavedSections();
  useSettingsDraft('workspace', { dirty, saving, save, discard });

  const err = (key: string) => (showErrors && errors[key] ? t(`errors.${errors[key]}`) : null);
  const editable = canEdit && !saving;
  const now = useNowIn(saved ? saved.timezone || appZone : undefined);
  const hours = saved?.working_hours ?? {};
  const today = (now && hours[now.day]) ?? [];
  // No hours on any day means the inbox is always open.
  const openToday = !WEEKDAYS.some((day) => hours[day]?.length) ? t('alwaysOpen')
    : today.length ? today.map((range) => <span key={range.start} className="block whitespace-nowrap">{range.start}–{range.end}</span>) : tHours('closed');
  const origin = typeof window === 'undefined' ? '' : window.location.origin;
  return (
    <section data-support-area="settings.workspace" className="animate-in fade-in-50 duration-200">
      <SettingsPanelHead title={t('title')} />
      {loadFailed ? (
        <div className="space-y-8">
          <InlineError message={t('loadFailed')} />
          <SettingsGroup title={t('regionTitle')}><AreaScope area="own"><CurrencyRow /></AreaScope></SettingsGroup>
          <AddWorkspaceCard />
          {accountRole === 'owner' ? <SettingsAdvanced><EmailTestCard /></SettingsAdvanced> : null}
          {/* Leaving or deleting the workspace must not depend on the card above loading. */}
          <SettingsGroup icon={TriangleAlert} tone="danger" title={t('dangerTitle')}><WorkspaceActions /></SettingsGroup>
        </div>
      ) : !draft ? (
        <SettingsLoading rows={4} />
      ) : (
        <div className="space-y-8">
          <SettingsHero
            testId="workspace-card"
            title={draft.name || '—'}
            media={
              <span aria-hidden className="grid size-14 place-items-center rounded-xl bg-primary text-xl font-bold text-primary-foreground">
                {(draft.name.trim() || '—').charAt(0).toUpperCase()}
              </span>
            }
            meta={saved?.slug ? <CopyValue value={`${origin}/w/${saved.slug}`} label={t('link')} /> : null}
            facts={[
              { label: t('localTime'), value: now?.time ?? '—' },
              ...(inbox ? [{ label: t('openToday'), value: openToday }] : []),
            ]}
          />
          <SettingsGroup icon={Building2} title={t('detailsTitle')} footer={!canEdit ? t('adminsOnly') : undefined}>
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
              </div>
            </SettingsRow>
          </SettingsGroup>

          <SettingsGroup icon={Globe} title={t('regionTitle')}>
            <SettingsRow label={tHours('timezone')} hint={t('timezoneHint')} htmlFor="workspace-timezone">
              <TimeZonePicker
                id="workspace-timezone"
                value={draft.timezone || appZone}
                disabled={!canEditZone || saving}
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
            <AreaScope area="own"><CurrencyRow /></AreaScope>
            {/* Working hours are edited on Inbox rules only (the same saved setting); this row links there. */}
            {inbox && <SettingsRow label={tHours('hours')}>
              <div className="flex flex-col items-start">
                <Button variant="outline" className="min-h-11 sm:min-h-8" render={<Link href="/settings?tab=inbox" onClick={(event) => {
                  // Leaving General with unsaved edits (this form's or the currency row's) drops them; ask first, like the rail does.
                  if (!dirty && unsaved.size === 0) return;
                  event.preventDefault();
                  void confirm({ title: tLeave('leaveConfirm'), confirmLabel: tLeave('leave'), destructive: true })
                    .then((leave) => { if (leave) router.push('/settings?tab=inbox'); });
                }} />} nativeButton={false}>
                  {t('hoursEdit')}
                </Button>
              </div>
            </SettingsRow>}
          </SettingsGroup>

          <AddWorkspaceCard />
          {accountRole === 'owner' ? <SettingsAdvanced><EmailTestCard /></SettingsAdvanced> : null}

          {/* Leave and Delete workspace: their own last card, at the bottom of the page. */}
          <SettingsGroup icon={TriangleAlert} tone="danger" title={t('dangerTitle')}>
            <WorkspaceActions name={saved?.name ?? draft.name} />
          </SettingsGroup>
        </div>
      )}
    </section>
  );
}
