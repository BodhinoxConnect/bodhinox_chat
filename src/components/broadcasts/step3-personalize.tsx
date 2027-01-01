'use client';

import { useEffect, useMemo, useState } from 'react';
import { createClient } from '@/lib/data/client';
import { CustomField, MessageTemplate } from '@/types';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { ChevronLeft, ArrowRight, ImageIcon, MapPin, TicketPercent } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { fromZonedInput, toZonedInput } from '@/lib/time/workspace-time';
import { applyUtm, trackedButtonIndex, UTM_MAX, validTrackedUrl } from '@/lib/broadcasts/tracking';
import type { LinkTags } from '@/lib/broadcast-create';
import type { MissingValueMode } from '@/lib/broadcasts/personalise-flag';
import { MEDIA_HEADER_SPECS } from '@/lib/whatsapp/media-header-types';
import { isProductTemplateKind } from '@/lib/whatsapp/product-templates';
import { CampaignProductsField, campaignProductsReady, type CampaignProductsFieldProps } from './campaign-products-field';
import { templateKindOf } from '@/lib/whatsapp/template-validators';
import { BookingPageLinkPicker } from '@/components/appointments/booking-page-link-picker';
import {
  COUPON_CODE_MAX_LENGTH,
  cardVariableKey,
  parseLocation,
  templateSendNeeds,
  type CampaignSendExtras,
} from '@/lib/whatsapp/template-send-params';
import { ONE_TIME_CODE_LIMITS, ONE_TIME_CODE_TOKEN, readOneTimeCode } from '@/lib/flows/one-time-code-config';
import { PICK_LINK_TOKEN, PICK_TOKEN } from '@/lib/commerce/product-picks-config';
import { DatePicker } from '@/components/ui/date-picker';

type VariableType = 'static' | 'field' | 'custom_field' | 'csv_column';

interface VariableMapping {
  type: VariableType;
  value: string;
  /** Used when a person has no value (v3.1-a). */
  fallback?: string;
}

interface Step3Props {
  template: MessageTemplate;
  variables: Record<string, VariableMapping>;
  onUpdate: (variables: Record<string, VariableMapping>) => void;
  /** Media URL for an IMAGE/VIDEO/DOCUMENT header, when the template has one. */
  headerMediaUrl: string;
  onHeaderMediaUrlChange: (url: string) => void;
  /** Columns of an uploaded CSV audience; each row fills its own value. Empty otherwise. */
  csvColumns?: string[];
  /** Destination for a click-tracked link button (only asked for trackable templates). */
  trackedUrl?: string;
  onTrackedUrlChange?: (url: string) => void;
  /** Link tags for the tracked link (ie-b); the fields show only with utmEnabled. */
  utmEnabled?: boolean;
  utm?: LinkTags;
  onUtmChange?: (utm: LinkTags) => void;
  /** Location, offer end and coupon code: one value for every recipient. */
  sendExtras?: CampaignSendExtras;
  onSendExtrasChange?: (extras: CampaignSendExtras) => void;
  /** One discount code per person (backlog 341), for admins. */
  oneTimeCodesEnabled?: boolean;
  /** Backlog 357: each person's recommended product and its link are on offer. */
  productPicksEnabled?: boolean;
  /** The CSV sends once per row, which the server refuses together with one-time codes. */
  duplicatesAllowed?: boolean;
  /** Fallback texts and the missing-value choice (v3.1-a); nothing new shows without it. */
  fallbackEnabled?: boolean;
  missingValues?: MissingValueMode;
  onMissingValuesChange?: (mode: MissingValueMode) => void;
  /** An A/B test never skips people, so it offers fallback texts only. */
  hideMissingChoice?: boolean;
  /** A picture or file per person from a CSV column (v3.1-a); '' = the same for everyone. */
  mediaPerPersonEnabled?: boolean;
  headerMediaColumn?: string;
  onHeaderMediaColumnChange?: (column: string) => void;
  /** Product templates (backlog 75): the sending number and the product names; the products are in sendExtras. */
  productChoice?: Pick<CampaignProductsFieldProps, 'names' | 'onNames' | 'fromNumberId' | 'onFromNumberChange'>;
  onNext: () => void;
  onBack: () => void;
}

const MEDIA_HEADER_TYPES = ['image', 'video', 'document'] as const;
type MediaHeaderType = (typeof MEDIA_HEADER_TYPES)[number];

function isMediaHeaderType(value: unknown): value is MediaHeaderType {
  return MEDIA_HEADER_TYPES.includes(value as MediaHeaderType);
}

function isValidHttpUrl(value: string): boolean {
  try {
    const u = new URL(value);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

const contactFields = [
  { value: 'name', labelKey: 'name' },
  { value: 'phone', labelKey: 'phone' },
  { value: 'email', labelKey: 'email' },
];

const UTM_FIELDS = [
  { key: 'source', placeholder: 'whatsapp' },
  { key: 'medium', placeholder: 'campaign' },
  { key: 'campaign', placeholder: 'diwali_sale' },
] as const;

export function Step3Personalize({
  template,
  variables,
  onUpdate,
  headerMediaUrl,
  onHeaderMediaUrlChange,
  csvColumns = [],
  oneTimeCodesEnabled = false,
  productPicksEnabled = false,
  duplicatesAllowed = false,
  trackedUrl = '',
  onTrackedUrlChange,
  utmEnabled = false,
  utm = {},
  onUtmChange,
  sendExtras = {},
  onSendExtrasChange,
  fallbackEnabled = false,
  missingValues = 'skip',
  onMissingValuesChange,
  hideMissingChoice = false,
  mediaPerPersonEnabled = false,
  headerMediaColumn = '',
  onHeaderMediaColumnChange,
  productChoice,
  onNext,
  onBack,
}: Step3Props) {
  // The tracking button must point at this app; the origin is read after mount.
  const [origin, setOrigin] = useState('');
  useEffect(() => setOrigin(window.location.origin), []);
  const tracked = origin ? trackedButtonIndex(template, origin) >= 0 : false;
  const trackedInvalid = tracked && !validTrackedUrl(trackedUrl.trim());
  const trimmedUtm: LinkTags = { source: utm.source?.trim(), medium: utm.medium?.trim(), campaign: utm.campaign?.trim() };
  const taggedUrl = utmEnabled ? applyUtm(trackedUrl.trim(), trimmedUtm) : '';
  const t = useTranslations('Broadcasts.wizard');
  const tCode = useTranslations('Commerce.settings.marketing.cartSeries');
  const [customFields, setCustomFields] = useState<CustomField[]>([]);
  const [loadingFields, setLoadingFields] = useState(true);
  // The workspace's custom fields, for mapping. The preview is the wizard's sticky phone.
  useEffect(() => {
    let cancelled = false;
    createClient().from('custom_fields').select('*').order('field_name')
      .then(({ data }: { data: CustomField[] | null }) => { if (!cancelled) { setCustomFields(data ?? []); setLoadingFields(false); } },
        () => { if (!cancelled) setLoadingFields(false); });
    return () => { cancelled = true; };
  }, []);

  const needs = useMemo(() => templateSendNeeds(template), [template]);
  // Every mapped slot: body placeholders, then each carousel card's
  // (keys "c<card>_<n>", frozen per recipient after the body values).
  const slots = useMemo(
    () => [
      ...needs.bodyVars.map((n) => ({ key: String(n), label: `{{${n}}}` })),
      ...needs.cards.flatMap((card) =>
        card.bodyVars.map((n) => ({
          key: cardVariableKey(card.index, n),
          label: t('personalize.cardVariable', { n: card.index + 1, var: `{{${n}}}` }),
        })),
      ),
    ],
    [needs, t],
  );

  // Typed text is kept here; the parent only ever holds valid values.
  const [locationDraft, setLocationDraft] = useState(() => ({
    latitude: sendExtras.location ? String(sendExtras.location.latitude) : '',
    longitude: sendExtras.location ? String(sendExtras.location.longitude) : '',
    name: sendExtras.location?.name ?? '',
    address: sendExtras.location?.address ?? '',
  }));
  // The offer end is typed and shown in the workspace time zone.
  const { timeZone, zoneShort } = useWorkspaceTime();
  const [offerEnds, setOfferEnds] = useState(() => {
    const ms = sendExtras.offerExpirationTimeMs;
    return ms ? toZonedInput(new Date(ms), timeZone) : '';
  });

  function updateExtras(patch: Partial<CampaignSendExtras>) {
    const next: CampaignSendExtras = { ...sendExtras, ...patch };
    for (const k of Object.keys(next) as (keyof CampaignSendExtras)[]) {
      if (next[k] === undefined) delete next[k];
    }
    onSendExtrasChange?.(next);
  }

  function changeLocation(patch: Partial<typeof locationDraft>) {
    const draft = { ...locationDraft, ...patch };
    setLocationDraft(draft);
    const parsed =
      draft.latitude.trim() && draft.longitude.trim() ? parseLocation(draft) : null;
    updateExtras({ location: parsed?.ok ? parsed.value : undefined });
  }

  function changeOfferEnds(value: string) {
    setOfferEnds(value);
    const ms = value ? fromZonedInput(value, timeZone)?.getTime() ?? NaN : NaN;
    updateExtras({ offerExpirationTimeMs: Number.isFinite(ms) ? ms : undefined });
  }

  const productKind = isProductTemplateKind(template.template_kind) ? template.template_kind : null;
  const productsError = !!productKind && !campaignProductsReady(productKind, sendExtras.products);
  const locationError = needs.location && !sendExtras.location;
  // The server checks the end against the send (or schedule) time again.
  const offerPast = !!sendExtras.offerExpirationTimeMs && sendExtras.offerExpirationTimeMs <= Date.now();
  const offerError = needs.offerExpiration && (!sendExtras.offerExpirationTimeMs || offerPast);

  // Templates with an IMAGE/VIDEO/DOCUMENT header need a media URL at
  // send time — Meta requires the media component on every delivery and
  // rejects the broadcast without it. The field is hidden for text-only
  // headers.
  const mediaHeaderType = isMediaHeaderType(template.header_type)
    ? template.header_type
    : null;

  // Seed the field with the template's stored sample URL the first time
  // we land on a media-header template, so the common "reuse the
  // approved media" case needs no typing. Only seeds when empty to avoid
  // clobbering a URL the user already edited.
  useEffect(() => {
    if (mediaHeaderType && !headerMediaUrl && template.header_media_url) {
      onHeaderMediaUrlChange(template.header_media_url);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mediaHeaderType, template.header_media_url]);

  // A picture or file per person (v3.1-a): "one per person" stays open until its column is picked.
  const canPickColumn = mediaPerPersonEnabled && csvColumns.length > 0 && !!mediaHeaderType && templateKindOf(template) === 'standard'
    && template.status === 'APPROVED';
  const [perPersonOpen, setPerPersonOpen] = useState(false);
  const perPerson = canPickColumn && (perPersonOpen || !!headerMediaColumn);

  const headerMediaError = useMemo<'missing' | 'invalid' | null>(() => {
    if (!mediaHeaderType) return null;
    if (perPerson) return headerMediaColumn ? null : 'missing';
    const value = headerMediaUrl.trim();
    if (!value) return 'missing';
    if (!isValidHttpUrl(value)) return 'invalid';
    return null;
  }, [mediaHeaderType, headerMediaUrl, perPerson, headerMediaColumn]);

  /**
   * A placeholder is "unmapped" if the user hasn't picked either a
   * static value or a field/custom-field source. Blocks Next until
   * every placeholder has something — otherwise the broadcast would
   * ship with empty strings and confuse recipients.
   */
  const unmappedKeys = useMemo(() => {
    const missing: string[] = [];
    for (const { key, label } of slots) {
      const mapping = variables[key];
      // A CSV-column mapping is stale once the audience is no longer that CSV.
      if (!mapping || !mapping.value?.trim() || (mapping.type === 'csv_column' && !csvColumns.includes(mapping.value))) {
        missing.push(label);
      }
    }
    return missing;
  }, [slots, variables, csvColumns]);

  // Someone can still be without a value: a per-person variable has no fallback text.
  const showMissingChoice = fallbackEnabled && !hideMissingChoice && slots.some(({ key }) => {
    const mapping = variables[key];
    return !!mapping && mapping.type !== 'static' && !mapping.fallback?.trim();
  });

  // One code per person (backlog 341): a variable holds the token, and the copy code button always takes the person's own code.
  const oneTimeCode = sendExtras.oneTimeCode;
  const offerOneTimeCode = oneTimeCodesEnabled || !!oneTimeCode;
  const oneTimeError = !!oneTimeCode && !readOneTimeCode(oneTimeCode);
  const oneTimeDuplicates = !!oneTimeCode && duplicatesAllowed;
  const isCodeVariable = (mapping: VariableMapping | undefined) => mapping?.type === 'static' && mapping.value === ONE_TIME_CODE_TOKEN;
  // Backlog 357: the person's recommended product or its link, as a token in a fixed text.
  const pickKind = (mapping: VariableMapping | undefined) => mapping?.type !== 'static' ? null
    : mapping.value === PICK_TOKEN ? 'product_pick' as const : mapping.value === PICK_LINK_TOKEN ? 'product_pick_link' as const : null;
  const applyOneTimeCode = () => updateExtras({ oneTimeCode: oneTimeCode ?? { percent: 10, hours: 48 }, couponCode: undefined });

  function changeType(key: string, type: string | null) {
    if (type === 'one_time_code') {
      updateVariable(key, { type: 'static', value: ONE_TIME_CODE_TOKEN, fallback: undefined });
      applyOneTimeCode();
      return;
    }
    updateVariable(key, type === 'product_pick' || type === 'product_pick_link'
      ? { type: 'static', value: type === 'product_pick' ? PICK_TOKEN : PICK_LINK_TOKEN, fallback: undefined }
      : { type: type as VariableType, value: '', fallback: undefined });
    // The last place for the code went away.
    if (oneTimeCode && !needs.couponButtons.length && !slots.some((slot) => slot.key !== key && isCodeVariable(variables[slot.key])))
      updateExtras({ oneTimeCode: undefined });
  }

  function changeCouponKind(kind: string) {
    if (kind === 'own') { applyOneTimeCode(); return; }
    updateExtras({ oneTimeCode: undefined });
    onUpdate(Object.fromEntries(Object.entries(variables).map(([key, mapping]) => [key, isCodeVariable(mapping) ? { ...mapping, value: '' } : mapping])));
  }

  function updateVariable(key: string, patch: Partial<VariableMapping>) {
    const current = variables[key] ?? { type: 'static' as VariableType, value: '' };
    onUpdate({
      ...variables,
      [key]: { ...current, ...patch },
    });
  }

  return (
    <div data-support-area="campaigns.new-broadcast.personalize" className="space-y-6">
      <div>
        <h2 className="text-base font-semibold text-foreground">{t('personalize.title')}</h2>
      </div>

      {productKind && productChoice && (
        <CampaignProductsField kind={productKind} templateWaba={(template as { waba_id?: string | null }).waba_id}
          products={sendExtras.products} onChange={(products) => updateExtras({ products })} {...productChoice} />
      )}

      {mediaHeaderType && (
        <div className="rounded-xl border border-border p-4">
          <div className="mb-3 flex items-center gap-2">
            <ImageIcon className="h-4 w-4 text-primary" />
            <p className="text-sm font-medium text-foreground">{t('personalize.headerImage')}</p>
            <span className="inline-flex items-center rounded-md bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary">
              {mediaHeaderType}
            </span>
          </div>
          {canPickColumn && (
            <RadioGroup
              className="mb-3 gap-0"
              aria-label={t('personalize.headerImage')}
              value={perPerson ? 'own' : 'same'}
              onValueChange={(value) => { setPerPersonOpen(value === 'own'); if (value !== 'own') onHeaderMediaColumnChange?.(''); }}
            >
              <label className="flex min-h-9 cursor-pointer items-center gap-2 text-sm text-foreground">
                <RadioGroupItem value="same" />
                {t('personalize.mediaSame')}
              </label>
              <label className="flex min-h-9 cursor-pointer items-center gap-2 text-sm text-foreground">
                <RadioGroupItem value="own" />
                {t('personalize.mediaPerPerson')}
              </label>
            </RadioGroup>
          )}
          {perPerson ? (
            <div>
              <label htmlFor="header-media-column" className="mb-1.5 block text-xs font-medium text-muted-foreground">
                {t('personalize.mediaColumnLabel')}
              </label>
              <Select value={headerMediaColumn || undefined} onValueChange={(val) => onHeaderMediaColumnChange?.(val || '')}>
                <SelectTrigger id="header-media-column" className="w-full border-border bg-muted text-foreground">
                  <SelectValue placeholder={t('personalize.selectCsvColumn')} />
                </SelectTrigger>
                <SelectContent className="border-border bg-popover">
                  {csvColumns.map((column) => (
                    <SelectItem key={column} value={column}>{column}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="mt-1.5 text-xs text-muted-foreground">
                {t('personalize.mediaColumnHint', {
                  formats: MEDIA_HEADER_SPECS[mediaHeaderType].formats,
                  max: MEDIA_HEADER_SPECS[mediaHeaderType].maxBytes / 1024 / 1024,
                })}
              </p>
            </div>
          ) : (<>
          <label className="mb-1.5 block text-xs font-medium text-muted-foreground">
            {t('personalize.imageUrl')}
          </label>
          <Input
            type="url"
            value={headerMediaUrl}
            onChange={(e) => onHeaderMediaUrlChange(e.target.value)}
            placeholder={t('personalize.imageUrlPlaceholder')}
            className="border-border bg-muted text-foreground placeholder:text-muted-foreground"
          />
          {mediaHeaderType === 'image' &&
            headerMediaError === null &&
            headerMediaUrl.trim() && (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={headerMediaUrl.trim()}
                alt={t('personalize.headerPreviewAlt')}
                className="mt-3 max-h-40 rounded-lg border border-border object-contain"
              />
            )}
          {headerMediaError && (
            <p className="mt-1.5 text-xs text-amber-700 dark:text-amber-400">
              {headerMediaError === 'missing'
                ? t('personalize.mediaUrlRequired')
                : t('personalize.mediaUrlInvalid')}
            </p>
          )}
          </>)}
        </div>
      )}

      {needs.location && (
        <div className="space-y-3 rounded-xl border border-border p-4">
          <div className="flex items-center gap-2">
            <MapPin className="h-4 w-4 text-primary" />
            <p className="text-sm font-medium text-foreground">{t('personalize.locationTitle')}</p>
          </div>
          <p className="text-xs text-muted-foreground">{t('personalize.locationDesc')}</p>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor="campaign-lat" className="mb-1.5 block text-xs font-medium text-muted-foreground">{t('personalize.latitude')}</label>
              <Input id="campaign-lat" inputMode="decimal" value={locationDraft.latitude} onChange={(e) => changeLocation({ latitude: e.target.value })} placeholder="37.4847" className="border-border bg-muted text-foreground placeholder:text-muted-foreground" />
            </div>
            <div>
              <label htmlFor="campaign-lng" className="mb-1.5 block text-xs font-medium text-muted-foreground">{t('personalize.longitude')}</label>
              <Input id="campaign-lng" inputMode="decimal" value={locationDraft.longitude} onChange={(e) => changeLocation({ longitude: e.target.value })} placeholder="-122.1484" className="border-border bg-muted text-foreground placeholder:text-muted-foreground" />
            </div>
            <div>
              <label htmlFor="campaign-loc-name" className="mb-1.5 block text-xs font-medium text-muted-foreground">{t('personalize.locationName')}</label>
              <Input id="campaign-loc-name" value={locationDraft.name} onChange={(e) => changeLocation({ name: e.target.value })} className="border-border bg-muted text-foreground placeholder:text-muted-foreground" />
            </div>
            <div>
              <label htmlFor="campaign-loc-address" className="mb-1.5 block text-xs font-medium text-muted-foreground">{t('personalize.locationAddress')}</label>
              <Input id="campaign-loc-address" value={locationDraft.address} onChange={(e) => changeLocation({ address: e.target.value })} className="border-border bg-muted text-foreground placeholder:text-muted-foreground" />
            </div>
          </div>
          {locationError && (
            <p className="text-xs text-amber-700 dark:text-amber-400">{t('personalize.locationRequired')}</p>
          )}
        </div>
      )}

      {(needs.offerExpiration || needs.couponButtons.length > 0) && (
        <div className="space-y-3 rounded-xl border border-border p-4">
          <div className="flex items-center gap-2">
            <TicketPercent className="h-4 w-4 text-primary" />
            <p className="text-sm font-medium text-foreground">{t('personalize.offerTitle')}</p>
          </div>
          {needs.offerExpiration && (
            <div>
              <label htmlFor="campaign-offer-ends" className="mb-1.5 block text-xs font-medium text-muted-foreground">{t('personalize.offerEnds')} ({zoneShort})</label>
              <DatePicker id="campaign-offer-ends" time label={t('personalize.offerEnds')} value={offerEnds} onChange={(v) => changeOfferEnds(v)} variant="field" />
              <p className="mt-1.5 text-xs text-muted-foreground">{t('personalize.offerEndsDesc')}</p>
              {offerError && (
                <p className="mt-1.5 text-xs text-amber-700 dark:text-amber-400">
                  {offerPast ? t('personalize.offerEndsPast') : t('personalize.offerEndsRequired')}
                </p>
              )}
            </div>
          )}
          {needs.couponButtons.map((b) => (
            <div key={b.index}>
              <label htmlFor={oneTimeCode ? undefined : 'campaign-coupon'} className="mb-1.5 block text-xs font-medium text-muted-foreground">{t('personalize.couponCode', { text: b.text })}</label>
              {offerOneTimeCode && (
                <RadioGroup className="mb-2 gap-0" aria-label={t('personalize.couponCode', { text: b.text })} value={oneTimeCode ? 'own' : 'same'}
                  onValueChange={(value) => changeCouponKind(String(value))}>
                  <label className="flex min-h-9 cursor-pointer items-center gap-2 text-sm text-foreground">
                    <RadioGroupItem value="same" />
                    {t('personalize.couponSame')}
                  </label>
                  <label className="flex min-h-9 cursor-pointer items-center gap-2 text-sm text-foreground">
                    <RadioGroupItem value="own" />
                    {t('personalize.oneTimeCode')}
                  </label>
                </RadioGroup>
              )}
              {!oneTimeCode && (<>
              <Input
                id="campaign-coupon"
                value={sendExtras.couponCode ?? ''}
                maxLength={COUPON_CODE_MAX_LENGTH}
                onChange={(e) => updateExtras({ couponCode: e.target.value.trim() || undefined })}
                placeholder={b.example}
                className="border-border bg-muted text-foreground placeholder:text-muted-foreground"
              />
              <p className="mt-1.5 text-xs text-muted-foreground">{t('personalize.couponCodeDesc')}</p>
              </>)}
            </div>
          ))}
        </div>
      )}

      {oneTimeCode && (
        <div className="space-y-3 rounded-xl border border-border p-4">
          <div className="flex items-center gap-2">
            <TicketPercent className="h-4 w-4 text-primary" />
            <p className="text-sm font-medium text-foreground">{t('personalize.oneTimeCode')}</p>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {([['percent', tCode('percent'), ONE_TIME_CODE_LIMITS.percentMin, ONE_TIME_CODE_LIMITS.percentMax],
              ['hours', tCode('validHours'), ONE_TIME_CODE_LIMITS.hoursMin, ONE_TIME_CODE_LIMITS.hoursMax]] as const).map(([field, text, min, max]) => (
              <div key={field}>
                <label htmlFor={`one-time-${field}`} className="mb-1.5 block text-xs font-medium text-muted-foreground">{text}</label>
                <Input id={`one-time-${field}`} type="number" inputMode="numeric" min={min} max={max} value={oneTimeCode[field] || ''}
                  aria-invalid={!readOneTimeCode({ percent: 1, hours: 1, [field]: oneTimeCode[field] }) || undefined}
                  aria-describedby={oneTimeError ? 'one-time-error' : undefined}
                  onChange={(e) => updateExtras({ oneTimeCode: { ...oneTimeCode, [field]: Number(e.target.value) || 0 } })}
                  className="border-border bg-muted text-foreground" />
              </div>
            ))}
          </div>
          <p className="text-xs text-muted-foreground">{t('personalize.oneTimeHint')}</p>
          {oneTimeError && <p id="one-time-error" className="text-xs text-amber-700 dark:text-amber-400">{t('personalize.oneTimeLimits', ONE_TIME_CODE_LIMITS)}</p>}
          {oneTimeDuplicates && <p role="alert" className="text-xs text-amber-700 dark:text-amber-400">{t('personalize.oneTimeDuplicates')}</p>}
        </div>
      )}

      {slots.length === 0 && !mediaHeaderType && !productKind ? (
        <div className="rounded-xl border border-border p-6 text-center">
          <p className="text-sm text-muted-foreground">
            {t('personalize.noPreview')}
          </p>
        </div>
      ) : slots.length === 0 ? null : (
        <div className="space-y-4">
          {slots.map(({ key, label }) => {
            const mapping = variables[key] ?? { type: 'static', value: '' };

            return (
              <div
                key={key}
                className="rounded-xl border border-border p-4"
              >
                <div className="mb-3 flex items-center gap-2">
                  <span className="inline-flex items-center rounded-md bg-primary/10 px-2 py-0.5 text-xs font-mono font-medium text-primary">
                    {label}
                  </span>
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div>
                    <label className="mb-1.5 block text-xs font-medium text-muted-foreground">
                      {t('personalize.type')}
                    </label>
                    <Select
                      value={isCodeVariable(mapping) ? 'one_time_code' : pickKind(mapping) ?? mapping.type}
                      onValueChange={(val) => changeType(key, val)}
                    >
                      <SelectTrigger className="w-full border-border bg-muted text-foreground">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent className="border-border bg-popover">
                        <SelectItem value="static">{t('personalize.typeStatic')}</SelectItem>
                        <SelectItem value="field">{t('personalize.typeContact')}</SelectItem>
                        <SelectItem value="custom_field">
                          {t('personalize.typeCustom')}
                        </SelectItem>
                        {csvColumns.length > 0 && (
                          <SelectItem value="csv_column">{t('personalize.typeCsv')}</SelectItem>
                        )}
                        {(offerOneTimeCode || isCodeVariable(mapping)) && (
                          <SelectItem value="one_time_code">{t('personalize.oneTimeCode')}</SelectItem>
                        )}
                        {(productPicksEnabled || pickKind(mapping)) && (
                          <>
                            <SelectItem value="product_pick">{t('personalize.productPick')}</SelectItem>
                            <SelectItem value="product_pick_link">{t('personalize.productPickLink')}</SelectItem>
                          </>
                        )}
                      </SelectContent>
                    </Select>
                  </div>

                  {pickKind(mapping) && <p className="self-end text-xs text-muted-foreground">{t('personalize.productPickHint')}</p>}
                  {!isCodeVariable(mapping) && !pickKind(mapping) && <div>
                    <label className="mb-1.5 block text-xs font-medium text-muted-foreground">
                      {mapping.type === 'static' ? t('personalize.staticValue') : t('personalize.contactField')}
                    </label>
                    {mapping.type === 'static' ? (
                      <Input
                        value={mapping.value}
                        onChange={(e) =>
                          updateVariable(key, { value: e.target.value })
                        }
                        placeholder={t('personalize.enterValue')}
                        className="border-border bg-muted text-foreground placeholder:text-muted-foreground"
                      />
                    ) : mapping.type === 'field' ? (
                      <Select
                        value={mapping.value || undefined}
                        onValueChange={(val) =>
                          updateVariable(key, { value: val || '' })
                        }
                      >
                        <SelectTrigger className="w-full border-border bg-muted text-foreground">
                          <SelectValue placeholder={t('personalize.selectContactField')} />
                        </SelectTrigger>
                        <SelectContent className="border-border bg-popover">
                          {contactFields.map((field) => (
                            <SelectItem key={field.value} value={field.value}>
                              {t(`personalize.fieldMap.${field.labelKey}`)}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    ) : mapping.type === 'csv_column' ? (
                      <Select
                        value={mapping.value || undefined}
                        onValueChange={(val) => updateVariable(key, { value: val || '' })}
                      >
                        <SelectTrigger className="w-full border-border bg-muted text-foreground">
                          <SelectValue placeholder={t('personalize.selectCsvColumn')} />
                        </SelectTrigger>
                        <SelectContent className="border-border bg-popover">
                          {csvColumns.map((column) => (
                            <SelectItem key={column} value={column}>{column}</SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    ) : (
                      <Select
                        value={mapping.value || undefined}
                        onValueChange={(val) =>
                          updateVariable(key, { value: val || '' })
                        }
                      >
                        <SelectTrigger className="w-full border-border bg-muted text-foreground">
                          <SelectValue
                            placeholder={
                              loadingFields
                                ? t('personalize.loadingFields')
                                : customFields.length === 0
                                  ? t('personalize.noCustomFields')
                                  : t('personalize.selectCustomField')
                            }
                          />
                        </SelectTrigger>
                        <SelectContent className="border-border bg-popover">
                          {customFields.map((f) => (
                            <SelectItem key={f.id} value={f.id}>
                              {f.field_name}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    )}
                  </div>}
                </div>
                {fallbackEnabled && mapping.type !== 'static' && (
                  <div className="mt-3">
                    <label htmlFor={`fallback-${key}`} className="mb-1.5 block text-xs font-medium text-muted-foreground">
                      {t('personalize.fallbackLabel')}
                    </label>
                    <Input
                      id={`fallback-${key}`}
                      value={mapping.fallback ?? ''}
                      maxLength={1024}
                      onChange={(e) => updateVariable(key, { fallback: e.target.value || undefined })}
                      className="border-border bg-muted text-foreground placeholder:text-muted-foreground"
                    />
                    <p className="mt-1.5 text-xs text-muted-foreground">{t('personalize.fallbackHint')}</p>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {showMissingChoice && (
        <div className="rounded-xl border border-border bg-card p-4">
          <p className="mb-1 text-sm font-medium text-foreground">{t('personalize.missingTitle')}</p>
          <RadioGroup
            className="gap-0"
            aria-label={t('personalize.missingTitle')}
            value={missingValues}
            onValueChange={(value) => onMissingValuesChange?.(value as MissingValueMode)}
          >
            <label className="flex min-h-9 cursor-pointer items-center gap-2 text-sm text-foreground">
              <RadioGroupItem value="skip" />
              {t('personalize.missingSkip')}
            </label>
            <label className="flex min-h-9 cursor-pointer items-center gap-2 text-sm text-foreground">
              <RadioGroupItem value="send_empty" />
              {t('personalize.missingSendEmpty')}
            </label>
          </RadioGroup>
          <p className="mt-1.5 text-xs text-muted-foreground">{t('personalize.missingHint')}</p>
        </div>
      )}

      {tracked && (
        <div className="space-y-1.5 rounded-xl border border-border p-4">
          <label htmlFor="tracked-url" className="block text-sm font-medium text-foreground">{t('personalize.trackedUrl')}</label>
          <Input
            id="tracked-url"
            type="url"
            value={trackedUrl}
            onChange={(e) => onTrackedUrlChange?.(e.target.value)}
            placeholder="https://example.com/offer"
            className="border-border bg-muted text-foreground placeholder:text-muted-foreground"
          />
          <p className="text-xs text-muted-foreground">
            {trackedUrl.trim() && trackedInvalid ? t('personalize.trackedUrlInvalid') : t('personalize.trackedUrlHint')}
          </p>
          <BookingPageLinkPicker value={trackedUrl} onPick={(url) => onTrackedUrlChange?.(url)} />
          {utmEnabled && (
            <div className="space-y-1.5 pt-2">
              <p className="text-sm font-medium text-foreground">{t('personalize.utm.title')}</p>
              <div className="grid gap-2 sm:grid-cols-3">
                {UTM_FIELDS.map(({ key, placeholder }) => (
                  <label key={key} className="block space-y-1 text-xs text-muted-foreground">
                    {t(`personalize.utm.${key}`)}
                    <Input
                      maxLength={UTM_MAX}
                      value={utm[key] ?? ''}
                      onChange={(e) => onUtmChange?.({ ...utm, [key]: e.target.value })}
                      placeholder={placeholder}
                      className="border-border bg-muted text-foreground placeholder:text-muted-foreground"
                    />
                  </label>
                ))}
              </div>
              <p className="text-xs text-muted-foreground">{t('personalize.utm.hint')}</p>
              {!trackedInvalid && UTM_FIELDS.some(({ key }) => trimmedUtm[key]) && (
                <p className="truncate text-xs text-muted-foreground" title={taggedUrl}>{t('personalize.utm.preview', { url: taggedUrl })}</p>
              )}
            </div>
          )}
        </div>
      )}

      {unmappedKeys.length > 0 && (
        <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-400">
          {t.rich('personalize.unmappedWarning', {
            keys: unmappedKeys.join(', '),
            mono: (chunks) => <span className="font-mono font-semibold">{chunks}</span>,
          })}
        </div>
      )}

      <div className="flex items-center justify-between border-t border-border pt-4">
        <Button
          variant="outline"
          onClick={onBack}
          className="text-muted-foreground"
        >
          <ChevronLeft className="h-4 w-4" />
          {t('back')}
        </Button>
        <Button
          onClick={onNext}
          disabled={unmappedKeys.length > 0 || headerMediaError !== null || trackedInvalid || locationError || offerError || oneTimeError || oneTimeDuplicates || productsError}
          className="bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
        >
          {t('next')}
          <ArrowRight className="h-4 w-4" />
        </Button>
      </div>
    </div>
  );
}
