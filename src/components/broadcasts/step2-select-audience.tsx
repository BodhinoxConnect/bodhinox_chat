'use client';

import { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import { createClient } from '@/lib/data/client';
import { createPastedList, estimateInstagramAudience, type CampaignListTools } from '@/lib/broadcasts/campaign-client';
import { audienceReach, fetchLists, fetchSegments, pickableLists, type ListSummary, type SegmentSummary } from '@/lib/audience/client';
import { checkPastedNumbers, csvValueColumns, parseBroadcastCsv, PASTE_LIMITS, readCampaignCsv, recheckedCsv, withCsvCountryCode } from '@/lib/broadcast-csv';
import { AudienceLimitsFields } from '@/components/broadcasts/audience-limits-fields';
import { hasAudienceLimits } from '@/lib/broadcasts/audience-limits-flag';
import { campaignSendFrom } from '@/components/settings/numbers/number-select';
import { useWhatsAppNumbers } from '@/components/settings/numbers/use-whatsapp-numbers';
import { templateOnNumber } from '@/components/templates/template-manager-helpers';
import { CustomField, Tag } from '@/types';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { OptionSelect } from '@/components/ui/option-select';
import { InlineError } from '@/components/ui/inline-error';
import { toast } from 'sonner';
import {
  Users,
  Tags,
  Filter,
  Upload,
  ClipboardPaste,
  FileText,
  Loader2,
  ArrowRight,
  ChevronLeft,
  ListFilter,
  List,
  X,
} from 'lucide-react';
import { useTranslations } from 'next-intl';

type AudienceType = 'all' | 'tags' | 'custom_field' | 'csv' | 'segment' | 'list';
type CustomFieldOperator = 'is' | 'is_not' | 'contains';

interface CustomFieldFilter {
  fieldId: string;
  operator: CustomFieldOperator;
  value: string;
}

interface AudienceConfig {
  type: AudienceType;
  tagIds?: string[];
  customField?: CustomFieldFilter;
  csvContacts?: { phone: string; name?: string; values?: Record<string, string> }[];
  excludeTagIds?: string[];
  segmentId?: string;
  listId?: string;
  allowDuplicates?: boolean;
  /** Wizard only, never sent: the picked file, so toggling duplicates can re-read it after Back. */
  csvText?: string;
  /** Wizard only, never sent: the country code the CSV was checked with; undefined = read without the check. */
  csvCountryCode?: string;
  skipRecentDays?: number;
  onlyOptedIn?: boolean;
  countries?: string[];
  consentConfirmed?: boolean;
  csvFileName?: string;
}

/** The "Skip people messaged in the last X days" choices (0 = off). */
const SKIP_RECENT_CHOICES = [0, 1, 3, 7, 14, 30] as const;

interface Step2Props {
  /** Instagram campaigns cannot use a CSV and count only people inside their 24-hour window. SMS campaigns count by `reach`. */
  channel?: 'whatsapp' | 'instagram' | 'sms';
  /** SMS: how many of this audience would get the chosen template. Keep it stable: a new function counts again. */
  reach?: (audience: AudienceConfig) => Promise<number>;
  audience: AudienceConfig;
  onUpdate: (audience: AudienceConfig) => void;
  /** The matching count once known (null while counting or when it failed), for the wizard's summary. */
  onCountChange?: (count: number | null) => void;
  /** Check numbers and paste numbers (ie-b); null or omitted while they are switched off. */
  listTools?: CampaignListTools | null;
  /** Offer "Only people who opted in" and countries (CAMPAIGN_AUDIENCE_LIMITS_ENABLED); ones already chosen always show. */
  limits?: boolean;
  /** The template's WhatsApp account and the number chosen so far (null: none), so people are counted for the number that would send. */
  templateWaba?: string | null;
  fromNumberId?: string | null;
  onNext: () => void;
  onBack: () => void;
}

/** "Country code for numbers without +". */
function CountryCodeInput({ id, label, value, disabled, onChange }: { id: string; label: string; value: string; disabled?: boolean; onChange: (code: string) => void }) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <label htmlFor={id} className="text-xs text-muted-foreground">{label}</label>
      <span className="flex items-center gap-1">
        <span className="text-sm text-muted-foreground">+</span>
        <Input
          id={id}
          inputMode="numeric"
          maxLength={3}
          placeholder="91"
          value={value}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value.replace(/\D/g, '').slice(0, 3))}
          className="h-8 w-20"
        />
      </span>
    </div>
  );
}

export function Step2SelectAudience({
  channel = 'whatsapp',
  reach,
  audience,
  onUpdate,
  onCountChange,
  listTools = null,
  limits = false,
  templateWaba = null,
  fromNumberId: chosenNumberId = null,
  onNext,
  onBack,
}: Step2Props) {
  const t = useTranslations('Broadcasts.wizard');
  const tc = useTranslations('Campaigns');
  const hasListTools = listTools !== null;
  const skipRecentLabel = (days: number) => (days === 0 ? tc('sendControls.skipRecentOff') : tc('sendControls.skipRecentDays', { count: days }));

  const OPERATOR_OPTIONS = useMemo<{ value: CustomFieldOperator; label: string }[]>(() => [
    { value: 'is', label: t('selectAudience.operatorIs') },
    { value: 'is_not', label: t('selectAudience.operatorIsNot') },
    { value: 'contains', label: t('selectAudience.operatorContains') },
  ], [t]);

  // 'paste' is a way to make a list, not an audience type: the campaign then uses that list.
  type AudienceOption = { type: AudienceType | 'paste'; label: string; description: string; icon: typeof Users };
  const audienceOptions = useMemo<AudienceOption[]>(() => ([
    {
      type: 'all',
      label: t('selectAudience.method.all'),
      description: t('selectAudience.allDescLoading'),
      icon: Users,
    },
    {
      type: 'tags',
      label: t('selectAudience.method.tags'),
      description: t('selectAudience.tagDesc'),
      icon: Tags,
    },
    {
      type: 'custom_field',
      label: t('selectAudience.method.customField'),
      description: t('selectAudience.customFieldDesc'),
      icon: Filter,
    },
    {
      type: 'csv',
      label: t('selectAudience.method.csv'),
      description: t('selectAudience.csvDesc'),
      icon: Upload,
    },
    {
      type: 'segment',
      label: t('selectAudience.method.segment'),
      description: t('selectAudience.segmentDesc'),
      icon: ListFilter,
    },
    {
      type: 'list',
      label: t('selectAudience.method.list'),
      description: t('selectAudience.listDesc'),
      icon: List,
    },
    {
      type: 'paste',
      label: t('selectAudience.paste.title'),
      description: t('selectAudience.paste.desc'),
      icon: ClipboardPaste,
    },
  ] satisfies AudienceOption[]).filter((option) => (channel !== 'instagram' || option.type !== 'csv')
    && (option.type !== 'paste' || (hasListTools && channel === 'whatsapp'))), [t, channel, hasListTools]);
  const [segments, setSegments] = useState<SegmentSummary[] | null>(null);
  const [allLists, setLists] = useState<ListSummary[] | null>(null);
  const lists = allLists && pickableLists(allLists, [audience.listId]);

  // The lists that could not be read, each on its own, so none of them looks like an empty one. Retry asks again.
  const [failed, setFailed] = useState<Partial<Record<AudienceType, boolean>>>({});
  const markFailed = useCallback((type: AudienceType, value: boolean) => setFailed((prev) => (!!prev[type] === value ? prev : { ...prev, [type]: value })), []);
  const [attempt, setAttempt] = useState(0);
  const loadError = (type: AudienceType) => <InlineError className="py-3" onRetry={() => { markFailed(type, false); setAttempt((n) => n + 1); }} />;

  // Lazy-load saved segments and lists only when that audience type is active.
  useEffect(() => {
    if (audience.type === 'segment' && !segments) fetchSegments().then((rows) => { setSegments(rows); markFailed('segment', false); }).catch(() => markFailed('segment', true));
    if (audience.type === 'list' && !allLists) fetchLists().then((rows) => { setLists(rows); markFailed('list', false); }).catch(() => markFailed('list', true));
  }, [audience.type, segments, allLists, attempt, markFailed]);
  const [tags, setTags] = useState<Tag[]>([]);
  const [customFields, setCustomFields] = useState<CustomField[]>([]);
  const [loadingTags, setLoadingTags] = useState(false);
  const [loadingFields, setLoadingFields] = useState(false);
  const [estimatedCount, setEstimatedCount] = useState<number | null>(null);
  const [loadingCount, setLoadingCount] = useState(false);
  // The picked file's name lives on the audience (csvFileName) with the parsed
  // rows, so both survive stepping back and forth and a saved draft.
  const csvInputRef = useRef<HTMLInputElement>(null);

  // Paste numbers: held here only, until they are saved as a list.
  const [pasteMode, setPasteMode] = useState(false);
  const [pasteText, setPasteText] = useState('');
  const [pasteCode, setPasteCode] = useState<string | null>(null);
  const [pasteConsent, setPasteConsent] = useState(false);
  const [pasting, setPasting] = useState(false);
  // Exclude tags and skip-recent stay usable while a paste is saved: the save must keep what they are then.
  const audienceRef = useRef(audience);
  useEffect(() => { audienceRef.current = audience; }, [audience]);
  const [pasted, setPasted] = useState<{ listId: string; members: number; optedOut: number } | null>(null);
  const pasteCountryCode = pasteCode ?? listTools?.defaultCountryCode ?? '';
  const pasteCheck = useMemo(() => (pasteText.trim() ? checkPastedNumbers(pasteText, pasteCountryCode || null) : null), [pasteText, pasteCountryCode]);

  // Check numbers: the CSV read with the member's country code. The counts come from the same read as the rows.
  const csvCountryCode = audience.csvCountryCode ?? listTools?.defaultCountryCode ?? '';
  // A reopened draft holds the rows but not the file, so another code cannot be applied until it is uploaded again.
  const csvFileMissing = !!audience.csvContacts?.length && !audience.csvText;
  useEffect(() => {
    const rechecked = listTools && recheckedCsv(audience, listTools.defaultCountryCode);
    if (rechecked) onUpdate(rechecked);
  }, [listTools, audience, onUpdate]);
  const csvCheck = useMemo(() => (audience.type === 'csv' && audience.csvText && audience.csvCountryCode !== undefined
    ? parseBroadcastCsv(audience.csvText, { keepDuplicates: audience.allowDuplicates, check: { defaultCountryCode: audience.csvCountryCode || null } })
    : null), [audience.type, audience.csvText, audience.csvCountryCode, audience.allowDuplicates]);

  /** The four counts of a check; a part that is 0 is left out. */
  const countsLine = (counts: { ready: number; completed: number; duplicates: number; invalid: number }, code: string) => [
    counts.ready > 0 && t('selectAudience.checkNumbers.ready', { count: counts.ready }),
    counts.completed > 0 && t('selectAudience.checkNumbers.completed', { count: counts.completed, code }),
    counts.duplicates > 0 && t('selectAudience.checkNumbers.duplicates', { count: counts.duplicates }),
    counts.invalid > 0 && t('selectAudience.checkNumbers.invalid', { count: counts.invalid }),
  ].filter(Boolean).join(' · ');

  const csvCount = audience.csvContacts?.length ?? 0;
  // Only meaningful while the rows it produced are still in play —
  // picking another audience type wipes `csvContacts`.
  const csvFileName = csvCount > 0 ? audience.csvFileName ?? null : null;

  // Tags are used both by the primary "Filter by Tags" audience type
  // AND by the exclude-list below — so always load once on mount.
  useEffect(() => {
    async function fetchTags() {
      setLoadingTags(true);
      try {
        const db = createClient();
        const { data, error } = await db.from('tags').select('*').order('name');
        markFailed('tags', !!error);
        if (!error) setTags(data ?? []);
      } finally {
        setLoadingTags(false);
      }
    }
    fetchTags();
  }, [attempt, markFailed]);

  // Lazy-load custom fields only when that audience type is active.
  useEffect(() => {
    if (audience.type !== 'custom_field') return;
    async function fetchFields() {
      setLoadingFields(true);
      try {
        const db = createClient();
        const { data, error } = await db
          .from('custom_fields')
          .select('*')
          .order('field_name');
        markFailed('custom_field', !!error);
        if (!error) setCustomFields(data ?? []);
      } finally {
        setLoadingFields(false);
      }
    }
    fetchFields();
  }, [audience.type, attempt, markFailed]);

  const { numbers: allNumbers, loading: loadingNumbers } = useWhatsAppNumbers();
  const { from: fromNumberId } = campaignSendFrom(allNumbers, allNumbers.filter((n) => templateOnNumber({ waba_id: templateWaba }, n.waba_id)), chosenNumberId);
  const fetchEstimatedCount = useCallback(async () => {
    setLoadingCount(true);
    // Counted once it is known which number would send.
    if (channel !== 'instagram' && loadingNumbers) return;
    try {
      if (reach) {
        setEstimatedCount(await reach(audienceRef.current));
        return;
      }
      if (channel === 'instagram') {
        // Who an Instagram campaign reaches now: contacts inside their 24-hour window.
        setEstimatedCount((await estimateInstagramAudience({
          type: audience.type,
          tagIds: audience.tagIds,
          customField: audience.customField,
          excludeTagIds: audience.excludeTagIds,
          segmentId: audience.segmentId,
          listId: audience.listId,
          skipRecentDays: audience.skipRecentDays,
          onlyOptedIn: audience.onlyOptedIn,
          countries: audience.countries,
        })).eligible);
        return;
      }
      setEstimatedCount(
        await audienceReach({
          type: audience.type,
          tagIds: audience.tagIds,
          customField: audience.customField,
          csvContacts: audience.csvContacts,
          excludeTagIds: audience.excludeTagIds,
          segmentId: audience.segmentId,
          listId: audience.listId,
          allowDuplicates: audience.allowDuplicates,
          skipRecentDays: audience.skipRecentDays,
          onlyOptedIn: audience.onlyOptedIn,
          countries: audience.countries,
        }, fromNumberId),
      );
    } catch {
      setEstimatedCount(null);
    } finally {
      setLoadingCount(false);
    }
  }, [
    channel,
    loadingNumbers,
    fromNumberId,
    reach,
    audience.type,
    audience.tagIds,
    audience.customField,
    audience.csvContacts,
    audience.excludeTagIds,
    audience.segmentId,
    audience.listId,
    audience.allowDuplicates,
    audience.skipRecentDays,
    audience.onlyOptedIn,
    audience.countries,
  ]);

  useEffect(() => {
    fetchEstimatedCount();
  }, [fetchEstimatedCount]);

  useEffect(() => {
    onCountChange?.(loadingCount ? null : estimatedCount);
  }, [onCountChange, loadingCount, estimatedCount]);

  async function handleCsvChange(e: React.ChangeEvent<HTMLInputElement>) {
    const selected = e.target.files?.[0];
    if (!selected) return;

    const text = await selected.text();
    const code = hasListTools ? csvCountryCode : undefined;
    const result = readCampaignCsv(text, audience.allowDuplicates, code);

    if (!result.ok) {
      toast.error(
        result.error === 'missing_phone_column'
          ? t('selectAudience.errorCsvMissingPhone')
          : t('selectAudience.errorCsvParse'),
      );
      // Clear the input so re-picking the same corrected file still
      // fires `change` (the browser suppresses it for an identical value).
      e.target.value = '';
      // With the check on, keep the file: the right country code may make its numbers valid.
      const keep = code !== undefined && result.error === 'no_valid_rows';
      onUpdate({ ...audience, csvContacts: undefined, csvFileName: keep ? selected.name.slice(0, 255) : undefined,
        ...(code === undefined ? {} : { csvText: keep ? text : undefined, csvCountryCode: code, consentConfirmed: false }) });
      return;
    }

    // Rows without a leading `+` and country code were refused (issue
    // #586). Say so, or a spreadsheet export that stripped the `+` looks
    // like a mysteriously smaller audience.
    // With the check on, the counts under the file say it.
    if (result.invalid > 0 && code === undefined) {
      toast.warning(
        t('selectAudience.csvInvalidPhones', { count: result.invalid }),
      );
    }

    // A new file needs its consent confirmed again.
    onUpdate({ ...audience, csvContacts: result.contacts, csvText: text, csvFileName: selected.name.slice(0, 255), consentConfirmed: false, csvCountryCode: code });
  }

  async function savePasted() {
    setPasting(true);
    try {
      const { list, counts } = await createPastedList({ text: pasteText, defaultCountryCode: pasteCountryCode || null, consentConfirmed: pasteConsent });
      setLists(null);
      setPasted({ listId: list.id, members: list.member_count, optedOut: counts.opted_out });
      setPasteMode(false);
      setPasteText('');
      setPasteConsent(false);
      onUpdate({ ...audienceRef.current, type: 'list', listId: list.id });
      toast.success(t('selectAudience.paste.saved', { name: list.name }));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t('selectAudience.paste.failed'));
    } finally {
      setPasting(false);
    }
  }

  function toggleDuplicates(allow: boolean) {
    const result = audience.csvText ? readCampaignCsv(audience.csvText, allow, audience.csvCountryCode) : null;
    onUpdate({ ...audience, allowDuplicates: allow, ...(result?.ok ? { csvContacts: result.contacts } : {}) });
  }

  function toggleTag(tagId: string) {
    const current = audience.tagIds ?? [];
    const updated = current.includes(tagId)
      ? current.filter((id) => id !== tagId)
      : [...current, tagId];
    onUpdate({ ...audience, tagIds: updated });
  }

  function toggleExcludeTag(tagId: string) {
    const current = audience.excludeTagIds ?? [];
    const updated = current.includes(tagId)
      ? current.filter((id) => id !== tagId)
      : [...current, tagId];
    onUpdate({ ...audience, excludeTagIds: updated });
  }

  function updateCustomField(patch: Partial<CustomFieldFilter>) {
    const prev = audience.customField ?? {
      fieldId: '',
      operator: 'is' as CustomFieldOperator,
      value: '',
    };
    onUpdate({ ...audience, customField: { ...prev, ...patch } });
  }

  const isValid =
    audience.type === 'all' ||
    (audience.type === 'tags' && audience.tagIds && audience.tagIds.length > 0) ||
    (audience.type === 'custom_field' &&
      !!audience.customField?.fieldId &&
      audience.customField.value.length > 0) ||
    (audience.type === 'csv' &&
      audience.csvContacts &&
      audience.csvContacts.length > 0 &&
      audience.consentConfirmed === true) ||
    (audience.type === 'segment' && !!audience.segmentId) ||
    (audience.type === 'list' && !!audience.listId);

  return (
    <div data-support-area="campaigns.new-broadcast.audience" className="space-y-6">
      <h2 className="text-base font-semibold text-foreground">{t('selectAudience.title')}</h2>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {audienceOptions.map((option: AudienceOption) => {
          const isSelected = option.type === 'paste' ? pasteMode : !pasteMode && audience.type === option.type;
          const Icon = option.icon;
          return (
            <button
              key={option.type}
              disabled={pasting}
              onClick={() => {
                setPasteMode(option.type === 'paste');
                onUpdate({
                  ...audience,
                  type: option.type === 'paste' ? 'list' : option.type,
                  // Wipe shape fields from other types to avoid stale
                  // config leaking across selections.
                  tagIds: option.type === 'tags' ? audience.tagIds : undefined,
                  customField:
                    option.type === 'custom_field'
                      ? audience.customField
                      : undefined,
                  csvContacts:
                    option.type === 'csv' ? audience.csvContacts : undefined,
                  segmentId:
                    option.type === 'segment' ? audience.segmentId : undefined,
                  listId: option.type === 'list' ? audience.listId : undefined,
                  allowDuplicates: option.type === 'csv' ? audience.allowDuplicates : undefined,
                  csvText: option.type === 'csv' ? audience.csvText : undefined,
                  csvFileName: option.type === 'csv' ? audience.csvFileName : undefined,
                  csvCountryCode: option.type === 'csv' ? audience.csvCountryCode : undefined,
                  consentConfirmed: option.type === 'csv' ? audience.consentConfirmed : undefined,
                });
              }}
              className={`flex items-start gap-3 rounded-xl border p-4 text-left transition-colors duration-150 ${
                isSelected
                  ? 'border-primary bg-primary/10'
                  : 'border-border hover:bg-muted/60'
              }`}
            >
              <div
                className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg ${
                  isSelected
                    ? 'bg-primary/10 text-primary'
                    : 'bg-muted text-muted-foreground'
                }`}
              >
                <Icon className="h-4 w-4" />
              </div>
              <div>
                <p className="text-sm font-medium text-foreground">{option.label}</p>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {option.description}
                </p>
              </div>
            </button>
          );
        })}
      </div>

      {audience.type === 'segment' && (
        <div className="rounded-xl border border-border p-4">
          <label htmlFor="audience-segment" className="mb-2 block text-sm font-medium text-foreground">
            {t('selectAudience.selectSegment')}
          </label>
          {failed.segment ? loadError('segment') : segments === null ? (
            <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
          ) : segments.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t('selectAudience.noSegments')}</p>
          ) : (
            <OptionSelect
              id="audience-segment"
              className="h-9"
              value={audience.segmentId ?? ''}
              onValueChange={(segmentId) => onUpdate({ ...audience, segmentId: segmentId || undefined })}
              options={[
                { value: '', label: t('selectAudience.selectSegmentPlaceholder') },
                ...segments.map((s) => ({ value: s.id, label: s.name })),
              ]}
            />
          )}
          <p className="mt-2 text-xs text-muted-foreground">{t('selectAudience.segmentConsentNote')}</p>
        </div>
      )}

      {pasteMode && (
        <div className="space-y-3 rounded-xl border border-border p-4">
          <label htmlFor="paste-numbers" className="block text-sm font-medium text-foreground">{t('selectAudience.paste.title')}</label>
          <Textarea
            id="paste-numbers"
            rows={6}
            value={pasteText}
            disabled={pasting}
            onChange={(e) => setPasteText(e.target.value)}
            placeholder={t('selectAudience.paste.placeholder', { count: listTools?.pasteLimit ?? PASTE_LIMITS.numbers })}
          />
          <CountryCodeInput id="paste-country-code" label={t('selectAudience.checkNumbers.countryCode')} value={pasteCountryCode} onChange={setPasteCode} />
          {pasteCheck && (
            <p aria-live="polite" className="text-xs text-muted-foreground">
              {pasteCheck.tooMany
                ? t('selectAudience.paste.tooMany', { count: PASTE_LIMITS.numbers })
                : countsLine({ ready: pasteCheck.numbers.length, ...pasteCheck }, pasteCountryCode)}
            </p>
          )}
          <label className="flex min-h-11 items-start gap-2 rounded-lg bg-muted/50 p-3 text-sm text-foreground">
            <Checkbox className="mt-0.5" checked={pasteConsent} disabled={pasting} onCheckedChange={(checked) => setPasteConsent(checked === true)} />
            <span>
              {tc('sendControls.csvConsent')}
              <span className="block text-xs text-muted-foreground">{t('selectAudience.paste.consentHint')}</span>
            </span>
          </label>
          <Button onClick={savePasted} disabled={pasting || !pasteConsent || !pasteCheck?.numbers.length}>
            {pasting && <Loader2 className="h-4 w-4 animate-spin" />}
            {t('selectAudience.paste.save')}
          </Button>
        </div>
      )}

      {audience.type === 'list' && !pasteMode && (
        <div className="rounded-xl border border-border p-4">
          <label htmlFor="audience-list" className="mb-2 block text-sm font-medium text-foreground">
            {t('selectAudience.selectList')}
          </label>
          {failed.list ? loadError('list') : lists === null ? (
            <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
          ) : lists.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t('selectAudience.noLists')}</p>
          ) : (
            <OptionSelect
              id="audience-list"
              className="h-9"
              value={audience.listId ?? ''}
              onValueChange={(listId) => onUpdate({ ...audience, listId: listId || undefined })}
              options={[
                { value: '', label: t('selectAudience.selectListPlaceholder') },
                ...lists.map((l) => ({ value: l.id, label: `${l.name} (${l.member_count})` })),
              ]}
            />
          )}
          {pasted && pasted.listId === audience.listId && (
            <p className="mt-2 text-xs text-foreground">
              {[t('selectAudience.paste.members', { count: pasted.members }),
                pasted.optedOut > 0 && t('selectAudience.paste.optedOut', { count: pasted.optedOut })].filter(Boolean).join(' · ')}
            </p>
          )}
          <p className="mt-2 text-xs text-muted-foreground">{t('selectAudience.segmentConsentNote')}</p>
        </div>
      )}

      {audience.type === 'tags' && (
        <div className="rounded-xl border border-border p-4">
          <p className="mb-3 text-sm font-medium text-foreground">{t('selectAudience.selectTags')}</p>
          {loadingTags ? (
            <Loader2 className="h-5 w-5 animate-spin text-primary" />
          ) : failed.tags ? loadError('tags') : tags.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              {t('selectAudience.noTagsFound')}
            </p>
          ) : (
            <div className="flex flex-wrap gap-2">
              {tags.map((tag) => {
                const isSelected = audience.tagIds?.includes(tag.id);
                return (
                  <button
                    type="button"
                    aria-pressed={isSelected}
                    key={tag.id}
                    onClick={() => toggleTag(tag.id)}
                    className={`inline-flex items-center rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
                      isSelected
                        ? 'border-primary/30 bg-primary/10 text-primary'
                        : 'border-border bg-muted text-muted-foreground hover:border-border'
                    }`}
                  >
                    <span
                      className="mr-1.5 h-2 w-2 rounded-full"
                      style={{ backgroundColor: tag.color }}
                    />
                    {tag.name}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      {audience.type === 'custom_field' && (
        <div className="space-y-3 rounded-xl border border-border p-4">
          <p className="text-sm font-medium text-foreground">{t('selectAudience.method.customField')}</p>
          {loadingFields ? (
            <Loader2 className="h-5 w-5 animate-spin text-primary" />
          ) : failed.custom_field ? loadError('custom_field') : customFields.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              {t('selectAudience.noFields')}
            </p>
          ) : (
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]">
              <OptionSelect
                aria-label={t('selectAudience.field')}
                className="h-9"
                value={audience.customField?.fieldId ?? ''}
                onValueChange={(fieldId) => updateCustomField({ fieldId })}
                options={[
                  { value: '', label: t('selectAudience.selectField') },
                  ...customFields.map((f) => ({ value: f.id, label: f.field_name })),
                ]}
              />
              <SegmentedControl
                aria-label={t('selectAudience.operator')}
                className="self-center"
                value={audience.customField?.operator ?? 'is'}
                onValueChange={(operator) => updateCustomField({ operator })}
                options={OPERATOR_OPTIONS}
              />
              <input
                type="text"
                value={audience.customField?.value ?? ''}
                onChange={(e) => updateCustomField({ value: e.target.value })}
                placeholder={t('selectAudience.valuePlaceholder')}
                className="h-9 rounded-lg border border-border bg-muted px-2.5 text-sm text-foreground outline-none placeholder:text-muted-foreground focus:border-primary focus:ring-1 focus:ring-primary"
              />
            </div>
          )}
        </div>
      )}

      {audience.type === 'csv' && (
        <div className="space-y-3 rounded-xl border border-border p-4">
          <div>
            <p className="text-sm font-medium text-foreground">
              {t('selectAudience.uploadCsv')}
            </p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {t('selectAudience.csvFormatDesc')}
            </p>
          </div>

          {listTools && (
            <div className="space-y-1.5 rounded-lg bg-muted/50 p-3">
              <p className="text-sm font-medium text-foreground">{t('selectAudience.checkNumbers.title')}</p>
              <p className="text-xs text-muted-foreground">{t(csvFileMissing ? 'selectAudience.checkNumbers.uploadAgain' : 'selectAudience.checkNumbers.hint')}</p>
              <CountryCodeInput id="csv-country-code" label={t('selectAudience.checkNumbers.countryCode')} value={csvFileMissing ? '' : csvCountryCode}
                disabled={csvFileMissing} onChange={(code) => onUpdate(withCsvCountryCode(audience, code))} />
            </div>
          )}

          <button
            type="button"
            onClick={() => csvInputRef.current?.click()}
            className="group flex w-full flex-col items-center gap-2 rounded-lg border border-dashed border-border bg-muted/40 px-4 py-6 text-center transition-colors hover:border-primary/40 hover:bg-muted/70"
          >
            <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-muted text-muted-foreground group-hover:text-foreground">
              {csvFileName ? (
                <FileText className="h-5 w-5" />
              ) : (
                <Upload className="h-5 w-5" />
              )}
            </div>
            <p className="text-sm text-foreground">
              {csvFileName ?? t('selectAudience.uploadCsv')}
            </p>
            {csvCount > 0 && (
              <p className="text-xs text-primary">
                {t('selectAudience.csvContactsFound', { count: csvCount })}
              </p>
            )}
          </button>

          {csvCheck && (
            <p aria-live="polite" className="text-xs text-muted-foreground">
              {csvCheck.ok
                ? countsLine({ ready: csvCheck.contacts.length, completed: csvCheck.completed ?? 0, duplicates: csvCheck.duplicates, invalid: csvCheck.invalid }, csvCountryCode)
                : t('selectAudience.checkNumbers.none')}
            </p>
          )}

          <input
            ref={csvInputRef}
            type="file"
            accept=".csv,text/csv"
            onChange={handleCsvChange}
            className="hidden"
          />

          <label className="flex min-h-11 items-start gap-2 text-sm text-foreground">
            <Checkbox
              className="mt-0.5"
              checked={audience.allowDuplicates === true}
              onCheckedChange={(checked) => toggleDuplicates(checked === true)}
            />
            <span>
              {t('selectAudience.allowDuplicates')}
              <span className="block text-xs text-muted-foreground">{t('selectAudience.allowDuplicatesHint')}</span>
            </span>
          </label>
          {/* Required: a CSV can add people who never wrote to the business. The server refuses it unticked. */}
          <label className="flex min-h-11 items-start gap-2 rounded-lg bg-muted/50 p-3 text-sm text-foreground">
            <Checkbox
              className="mt-0.5"
              checked={audience.consentConfirmed === true}
              onCheckedChange={(checked) => onUpdate({ ...audience, consentConfirmed: checked === true })}
            />
            <span>
              {tc(channel === 'sms' ? 'sms.csvConsent' : 'sendControls.csvConsent')}
              <span className="block text-xs text-muted-foreground">{tc(channel === 'sms' ? 'sms.csvConsentHint' : 'sendControls.csvConsentHint')}</span>
            </span>
          </label>
          {csvCount > 0 && csvValueColumns(audience.csvContacts ?? []).length > 0 && (
            <p className="text-xs text-muted-foreground">
              {t('selectAudience.csvColumnsFound', { columns: csvValueColumns(audience.csvContacts ?? []).join(', ') })}
            </p>
          )}
        </div>
      )}

      {/* Exclude list — applies regardless of audience type */}
      <div className="rounded-xl border border-border p-4">
        <div className="mb-3 flex items-center gap-2">
          <X className="h-4 w-4 text-red-600 dark:text-red-400" />
          <p className="text-sm font-medium text-foreground">
            {t('selectAudience.excludeTags')}
          </p>
        </div>
        {failed.tags ? loadError('tags') : tags.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t('selectAudience.noTagsFound')}</p>
        ) : (
          <div className="flex flex-wrap gap-2">
            {tags.map((tag) => {
              const isExcluded = audience.excludeTagIds?.includes(tag.id);
              return (
                <button
                  type="button"
                  aria-pressed={isExcluded}
                  key={tag.id}
                  onClick={() => toggleExcludeTag(tag.id)}
                  className={`inline-flex items-center rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
                    isExcluded
                      ? 'border-red-500/30 bg-red-500/10 text-red-600 dark:text-red-400'
                      : 'border-border bg-muted text-muted-foreground hover:border-border'
                  }`}
                >
                  <span
                    className="mr-1.5 h-2 w-2 rounded-full"
                    style={{ backgroundColor: tag.color }}
                  />
                  {tag.name}
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* WhatsApp only: a campaign changed to Instagram shows what it has until it is removed, instead of dropping it unseen. */}
      {((channel === 'whatsapp' && limits) || hasAudienceLimits(audience)) && (
        <AudienceLimitsFields value={audience} available={channel === 'whatsapp' && limits} onChange={(next) => onUpdate({ ...audience, ...next })} />
      )}

      {/* Frequency cap: applies to every audience type, in the count below and when sending. */}
      <div className="rounded-xl border border-border p-4">
        <p id="skip-recent-label" className="text-sm font-medium text-foreground">{tc('sendControls.skipRecent')}</p>
        <p className="mt-0.5 text-xs text-muted-foreground">{tc('sendControls.skipRecentHint')}</p>
        <Select
          value={String(audience.skipRecentDays ?? 0)}
          onValueChange={(value) => onUpdate({ ...audience, skipRecentDays: Number(value) || undefined })}
        >
          <SelectTrigger aria-labelledby="skip-recent-label" className="mt-2 h-11 w-full sm:w-60">
            <SelectValue>{(value: string) => skipRecentLabel(Number(value))}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            {SKIP_RECENT_CHOICES.map((days) => (
              <SelectItem key={days} value={String(days)}>{skipRecentLabel(days)}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {/* Audience Summary */}
      <div className="rounded-xl border border-border p-4">
        {loadingCount ? (
          <div className="flex items-center gap-2">
            <Loader2 className="h-4 w-4 animate-spin text-primary" />
            <span className="text-xs text-muted-foreground">{t('selectAudience.calculating')}</span>
          </div>
        ) : estimatedCount !== null ? (
          <div className="flex items-baseline gap-2" aria-live="polite">
            <Users className="size-5 self-center text-primary" aria-hidden />
            <strong className="text-3xl font-bold tracking-tight tabular-nums text-foreground">
              {estimatedCount.toLocaleString()}
            </strong>
            <span className="text-sm text-muted-foreground">
              {channel === 'sms' ? tc('sms.reach') : channel === 'instagram' ? tc('wizard.instagramReach') : t('selectAudience.estimatedRecipients')}
            </span>
          </div>
        ) : isValid ? (
          <InlineError message={t('scheduleSend.reachFailed')} onRetry={() => void fetchEstimatedCount()} />
        ) : (
          <p className="text-xs text-muted-foreground">
            {t('selectAudience.selectTypeForEstimate')}
          </p>
        )}
      </div>

      <div className="flex items-center justify-between border-t border-border pt-4">
        <Button
          variant="outline"
          onClick={onBack}
          disabled={pasting}
          className="text-muted-foreground"
        >
          <ChevronLeft className="h-4 w-4" />
          {t('back')}
        </Button>
        <Button
          onClick={onNext}
          disabled={!isValid}
          className="bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
        >
          {t('next')}
          <ArrowRight className="h-4 w-4" />
        </Button>
      </div>
    </div>
  );
}
