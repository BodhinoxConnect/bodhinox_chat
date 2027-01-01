'use client';

// "Create ad" (admins, ad management on): the ad builder that makes a
// click-to-WhatsApp, click-to-Instagram-Direct, instant-form lead or website
// traffic ad on the connected Page. One step on screen at a time, with Back and
// Next in the footer: 1. the ad type (WhatsApp Status is a WhatsApp ad shown only
// there) and ad account, or a start from a saved setup or an earlier ad; 2. people
// (countries, age, gender, where it shows) with Meta's audience size, budget and
// dates; 3. the ad (one image, a video, or a carousel, from the device or the media
// library; text, button) beside a live preview; 4. review.
// Rarely used fields sit under "More options", and an
// unnamed ad is named after its type and start day. "Save paused" and "Publish"
// (Meta reviews a published ad before it runs) are on the review step.
// The image uploads to the ad account first (POST /api/meta-ads/images); the
// ad is then queued (POST /api/meta-ads/drafts) and made by the worker; its
// progress shows in "Ads created in Bodhinox".

import { AiSparkles } from '@/components/ui/ai-sparkles';
import { DatePicker } from '@/components/ui/date-picker';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AtSign, Bookmark, Check, ChevronDown, CircleDashed, Film, Globe, ImagePlus, Images, Loader2, MessageCircle, MessagesSquare, Plus, Trash2, UserPlus, X } from 'lucide-react';
import { toast } from 'sonner';
import { useLocale, useTranslations } from 'next-intl';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { fromZonedInput, toZonedInput } from '@/lib/time/workspace-time';

import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { OptionSelect } from '@/components/ui/option-select';
import { authFetch } from '@/lib/auth/client';
import { isCurrencyCode } from '@/lib/commerce/money';
import { formatMoney } from '@/lib/format/money';
import { parseMoneyInput } from '@/lib/format/money-input';
import { countryName } from '@/lib/geo/country';
import { cn } from '@/lib/utils';
import type { LinkedAdAccount } from '@/lib/meta-ads/accounts';
import type { AdDraftDto, AdDraftSetup } from '@/lib/meta-ads/create';
import type { RunTimes } from '@/lib/meta-ads/graph';
import { windowRange } from '@/lib/meta-ads/run-times';
import { MediaLibraryBrowser, type PickedMedia } from '@/components/inbox/media-library/media-picker';
import type { AdStart } from './ad-writer';
import { isAdPicture, makeAdImage, safePictureUrl, uploadAdImage, type UploadedImage } from './ad-image';
import { useHeldPictures } from './picture-holds';
import { AdPreview } from './ad-preview';
import { showStep, STEP_WINDOW, StepPanes } from './step-panes';
import { amountText, dayName, hourName, plainAmount, runTimesText, startsNewAd, weekDays } from './ads-shared';
import { LeadFormDialog } from './lead-form-dialog';
import { TargetingPicker, type TargetingChoice } from './targeting-picker';

type Kind = 'whatsapp' | 'instagram_direct' | 'lead_form' | 'website' | 'messenger';
const KINDS: { kind: Kind; icon: typeof Globe }[] = [
  { kind: 'whatsapp', icon: MessageCircle },
  { kind: 'instagram_direct', icon: AtSign },
  { kind: 'lead_form', icon: UserPlus },
  { kind: 'website', icon: Globe },
  { kind: 'messenger', icon: MessagesSquare },
];
/** Kinds that run from the connected Page only (its Instagram account, its lead forms). */
const CONNECTED_PAGE_KINDS: Kind[] = ['instagram_direct', 'lead_form'];
/** The first step's rows: every ad type, and WhatsApp Status, which is a WhatsApp ad shown only there. */
const GOALS: { goal: Kind | 'status'; icon: typeof Globe }[] = [KINDS[0], { kind: 'status' as const, icon: CircleDashed }, ...KINDS.slice(1)]
  .map(({ kind, icon }) => ({ goal: kind, icon }));
/** Form fields a saved setup keeps. The last group belongs to one ad account and is only filled in for it. */
interface SavedSetup {
  kind?: Kind; budget?: string;
  /** Instead of `budget`, never in it: a form without total budgets then leaves the amount empty. */
  totalBudget?: string; runTimes?: RunTimes | null; bidCap?: string; countries?: string[]; ageMin?: number; ageMax?: number; gender?: 'all' | '1' | '2';
  primaryText?: string; headline?: string; description?: string; linkUrl?: string; cta?: string; welcome?: string;
  placements?: PlacementOption[]; interests?: TargetingChoice[]; places?: TargetingChoice[]; languages?: TargetingChoice[];
  whatsappNumber?: string; format?: Format; cards?: { headline: string; description: string; link: string; image: StoredImage | null }[];
  adAccountId?: string; pageId?: string; image?: StoredImage | null; video?: { id: string; name: string } | null; leadFormId?: string; include?: string[]; exclude?: string[];
  /** Audiences of an earlier ad the server could not find any more (never saved). */
  audiencesGone?: number;
  /** A website ad aimed at sales; without it the ad aims at visits. An empty pixelId: none was chosen yet. */
  sales?: { pixelId: string; event: SalesEvent };
}
/** An uploaded image that can still be shown later (its address at Meta, never this browser's own preview). */
type StoredImage = { hash: string; url: string };
/** Mirrors CTA_TYPES in src/lib/meta-ads/create.ts (not imported: that module is server-only). */
const CTAS: Record<'lead_form' | 'website', string[]> = {
  lead_form: ['SIGN_UP', 'LEARN_MORE', 'APPLY_NOW', 'GET_QUOTE', 'SUBSCRIBE', 'DOWNLOAD'],
  website: ['LEARN_MORE', 'SHOP_NOW', 'SIGN_UP', 'BOOK_TRAVEL', 'CONTACT_US', 'ORDER_NOW', 'GET_OFFER', 'APPLY_NOW', 'SUBSCRIBE', 'DOWNLOAD'],
};
/** Mirrors SALES_EVENTS in src/lib/meta-ads/graph.ts (server-only). */
const SALES_EVENTS = ['PURCHASE', 'ADD_TO_CART', 'INITIATED_CHECKOUT'] as const;
type SalesEvent = (typeof SALES_EVENTS)[number];
/** A pixel without an event of any kind this long is called quiet. */
const PIXEL_QUIET_MS = 7 * 86_400_000;
/** Mirrors PLACEMENTS in src/lib/meta-ads/graph.ts. WhatsApp Status runs click-to-WhatsApp and website ads only. */
const PLACEMENT_OPTIONS = ['facebook', 'instagram', 'messenger', 'audience_network', 'whatsapp_status'] as const;
type PlacementOption = (typeof PLACEMENT_OPTIONS)[number];
const STATUS_KINDS: Kind[] = ['whatsapp', 'website'];
/** Not with sales: no live test has shown yet that Meta takes the two together (the server refuses it too). */
export const statusFits = (kind: Kind, sales: boolean) => STATUS_KINDS.includes(kind) && !sales;
/** Where Meta does not show WhatsApp Status ads: the EU, the UK, Iran, Cuba, Russia and North Korea. */
const NO_STATUS_COUNTRIES = new Set(('AT BE BG HR CY CZ DK EE FI FR DE GR HU IE IT LV LT LU MT NL PL PT RO SK SI ES SE ' +
  'GB IR CU RU KP').split(' '));
const CAROUSEL_KINDS: Kind[] = ['whatsapp', 'lead_form', 'website'];
type Format = 'image' | 'video' | 'carousel';
interface Card { key: number; image: UploadedImage | null; headline: string; description: string; link: string }
const MAX_VIDEO_BYTES = 30 * 1024 * 1024;
/** Mirrors AD_TONES and AD_IMAGE_SHAPES in src/lib/ai/ad-creative.ts (server-only). */
const TONES = ['direct', 'warm', 'urgent'] as const;
const SHAPES = ['square', 'portrait', 'tall'] as const;
/** Audience size is asked for once the choices have rested this long (the route allows 30 a minute). */
const REACH_DELAY_MS = 1_200;
const AI_ERRORS = new Set(['member_limit', 'ai_not_configured', 'image_not_supported', 'image_refused', 'rate_limited', 'invalid_key', 'manage_not_enabled']);
const COMMON_COUNTRIES = ['IN', 'US', 'GB', 'AE', 'SA', 'SG', 'AU', 'CA', 'DE', 'BR', 'ID', 'MX'];
/** Every country code, for "Add a country" (shown by name). */
const ALL_COUNTRIES = (
  'AD AE AF AG AI AL AM AO AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BW BY BZ CA CC CD CF CG ' +
  'CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH ' +
  'GI GL GM GN GP GQ GR GT GU GW GY HK HN HR HT HU ID IE IL IM IN IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ ' +
  'LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI ' +
  'NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SK SL SM SN SO SR ' +
  'SS ST SV SX SY SZ TC TD TG TH TJ TL TM TN TO TR TT TV TW TZ UA UG US UY UZ VA VC VE VG VI VN VU WF WS XK YE YT ZA ZM ZW'
).split(' ');
const AGES = Array.from({ length: 48 }, (_, i) => 18 + i);
const SECTIONS = ['goal', 'audience', 'ad', 'review'] as const;
type Step = (typeof SECTIONS)[number];
const ERRORS = new Set(['invalid_request', 'invalid_choice', 'missing_scope', 'over_budget_cap', 'currency_not_supported', 'token_invalid', 'manage_not_enabled',
  'limit_needed', 'over_total_cap', 'no_scheduled_time', 'pixel_not_available', 'not_connected', 'rate_limited', 'meta_error']);

const HTTPS = /^https:\/\/\S+$/;

/** Chosen days of which none falls between start and end, in any time zone: the ad would never show. */
const neverRuns = (runTimes: RunTimes | null | undefined, startAt: Date | null, endAt: Date | null) =>
  !!runTimes?.days.length && !!startAt && !!endAt && windowRange(runTimes, startAt.getTime(), endAt.getTime()).most === 0;

/**
 * Which accordion sections are complete: [goal, audience, ad, review]. Review
 * needs nothing, so "Create paused" and "Publish" turn on once the first three
 * are true (adReady). Pure, so it is tested on its own.
 */
export function adSectionsValid(f: {
  account: string; name: string; budgetMinor: number | null; countries: string[]; ageMin: number; ageMax: number;
  startAt: Date | null; end: string; endAt: Date | null; bidCap: string; bidCapMinor: number | null;
  /** The budget is a total one: it needs an end, and may have days and hours. */
  total?: boolean; runTimes?: RunTimes | null;
  /** Aimed at sales without a pixel chosen. */
  pixelMissing?: boolean;
  primaryText: string; kind: Kind; linkUrl: string; leadFormId: string; format: Format;
  image: UploadedImage | null; video: { id: string } | null; cards: Pick<Card, 'image' | 'link'>[];
}): [boolean, boolean, boolean, boolean] {
  return [
    !!f.account && !f.pixelMissing,
    !!f.name.trim() && f.budgetMinor !== null && f.countries.length > 0 && f.ageMin <= f.ageMax && f.startAt !== null
      && (!f.total || !!f.end) && (!f.runTimes || f.runTimes.days.length > 0) && !neverRuns(f.runTimes, f.startAt, f.endAt)
      && (!f.end || (f.endAt !== null && f.endAt.getTime() > f.startAt.getTime() + 86_400_000))
      && (!f.bidCap.trim() || (f.bidCapMinor !== null && f.bidCapMinor <= f.budgetMinor)),
    !!f.primaryText.trim() && (f.kind !== 'website' || HTTPS.test(f.linkUrl.trim())) && (f.kind !== 'lead_form' || !!f.leadFormId)
      && (f.format === 'image' ? !!f.image : f.format === 'video' ? !!f.video && !!f.image
        : f.cards.length >= 2 && f.cards.every((c) => !!c.image && (!c.link.trim() || HTTPS.test(c.link.trim())))),
    true,
  ];
}

/** Create paused / Publish are enabled once goal, audience and ad are complete (Review is optional). */
export const adReady = (valid: readonly boolean[]) => valid[0] && valid[1] && valid[2];

/** What a saved setup keeps of the aim: sales stays sales without a pixel too, so it is never filled in for visits. */
export const savedSales = (sales: boolean, pixelId: string, event: SalesEvent): SavedSetup['sales'] => (sales ? { pixelId, event } : undefined);

/** A setup's audiences that can still be used here, and how many cannot. */
export function keptAudiences(setup: Pick<SavedSetup, 'include' | 'exclude' | 'audiencesGone'>, usable: readonly string[]) {
  const known = (ids: unknown): string[] => (Array.isArray(ids) ? ids.filter((id) => usable.includes(id)) : []);
  const include = known(setup.include), exclude = known(setup.exclude);
  const asked = (setup.include?.length ?? 0) + (setup.exclude?.length ?? 0) + (setup.audiencesGone ?? 0);
  return { include, exclude, gone: asked - include.length - exclude.length };
}

/** Stays on screen where the people are chosen and above the publish button: without them the ad can go to more people. */
export function AudiencesGone({ count }: { count: number }) {
  const ts = useTranslations('Ads.setups');
  if (count === 0) return null;
  return (
    <p role="alert" data-testid="create-ad-audiences-gone" className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-[13px] text-amber-800 dark:text-amber-200">
      {ts('audiencesGone', { count })}
    </p>
  );
}

/** A Page the ad account's login manages. */
export interface AdPage { id: string; name: string | null; connected: boolean; first?: true }

/** The Page an ad runs from, the one shown (they differ only with one login: some kinds always use the connected Page) and the ones to choose from. */
export function pageChoice(pages: AdPage[], chosen: string, { multi, connectedOnly }: { multi: boolean; connectedOnly: boolean }) {
  const own = pages.find((p) => p.first) ?? pages.find((p) => p.connected);
  const picked = pages.find((p) => p.id === chosen);
  const pageId = (multi && connectedOnly && !picked?.connected ? own : picked ?? own)?.id ?? '';
  return {
    pageId, shownPageId: connectedOnly && !multi ? own?.id ?? '' : pageId, choices: multi && connectedOnly ? pages.filter((p) => p.connected) : pages,
    /** The Page the login was connected with is not among those Meta still shows it. */
    firstLost: multi && pages.length > 0 && !pages.some((p) => p.first),
  };
}

/** The Page of a new ad, when there is a choice; and that the login lost its first one. */
export function PageField({ pages, chosen, multi, connectedOnly, onChoose }: {
  pages: AdPage[]; chosen: string; multi: boolean; connectedOnly: boolean; onChoose: (pageId: string) => void;
}) {
  const t = useTranslations('Ads.create');
  const { shownPageId, choices, firstLost } = pageChoice(pages, chosen, { multi, connectedOnly });
  return (
    <>
      {pages.length > 1 && (
        <div className="space-y-1">
          <Label htmlFor="create-ad-page">{t('page')}</Label>
          <OptionSelect id="create-ad-page" value={shownPageId}
            disabled={connectedOnly && choices.length < 2 || connectedOnly && !multi} onValueChange={onChoose}
            options={choices.map((p) => ({ value: p.id, label: `${p.name ?? p.id}${p.connected ? ` · ${t('connectedPage')}` : ''}` }))} />
          {connectedOnly && !multi && <p className="text-xs text-muted-foreground">{t('pageLocked')}</p>}
        </div>
      )}
      {firstLost && (
        <p role="status" className="text-xs text-amber-700 dark:text-amber-400">{t('firstPageLost')}</p>
      )}
    </>
  );
}

/** What an ad started from Audiences, Forms or an earlier ad already has. */
export type AdSeed = { audienceId: string; adAccountId: string } | { formId: string } | { earlierId: string; adAccountId: string };

export interface CreateAdDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  accounts: LinkedAdAccount[];
  /** Preselected ad account (the page's selection), else the primary one. */
  adAccountId: string | null;
  pageName: string | null;
  /** AD_TOTAL_BUDGET_ENABLED: a total budget, with days and hours, can be chosen. */
  canTotal?: boolean;
  /** AD_SALES_GOAL_ENABLED: a website ad can aim at sales. */
  canSales?: boolean;
  /** An ad Khaga wrote in the Ads agent view: opens filled in, on the first step that still needs something. A new object each time. */
  start?: AdStart | null;
  /** Opened from an audience or a lead form: that one is already chosen. A new object each time. */
  seed?: AdSeed | null;
  onCreated: () => void;
}

/** A carousel starts with two empty cards. */
const NO_CARDS: Card[] = [1, 2].map((key) => ({ key, image: null, headline: '', description: '', link: '' }));

export function CreateAdDialog({ open, onOpenChange, accounts, adAccountId, pageName, canTotal = false, canSales = false, start: startFrom = null, seed = null, onCreated }: CreateAdDialogProps) {
  const t = useTranslations('Ads.create');
  const { formatWith, timeZone } = useWorkspaceTime();
  const locale = useLocale();
  const [step, setStep] = useState<Step>('goal');
  const bodyRef = useRef<HTMLDivElement>(null);
  const tp = useTranslations('Ads.preview');
  const [busy, setBusy] = useState(false);
  const [kind, setKind] = useState<Kind>('whatsapp');
  const [account, setAccount] = useState<string>('');
  const [name, setName] = useState('');
  const [budget, setBudget] = useState('');
  const [budgetKind, setBudgetKind] = useState<'daily' | 'total'>('daily');
  const [chosenTimes, setRunTimes] = useState<RunTimes | null>(null);
  const total = canTotal && budgetKind === 'total';
  // Meta takes days and hours only with a total budget; the choice is kept, so it is back when that is.
  const runTimes = total ? chosenTimes : null;
  const [aim, setAim] = useState<'visits' | 'sales'>('visits');
  const [chosenPixel, setChosenPixel] = useState('');
  const [salesEvent, setSalesEvent] = useState<SalesEvent>('PURCHASE');
  /** The pixels of one ad account; `list` is null when they could not be read. */
  const [pixelsOf, setPixelsOf] = useState<{ account: string; list: { id: string; name: string | null; quiet: boolean }[] | null } | null>(null);
  const [pixelTry, setPixelTry] = useState(0);
  const sales = canSales && kind === 'website' && aim === 'sales';
  const pixels = pixelsOf?.account === account ? pixelsOf.list : undefined;
  // The only pixel is chosen by itself, but never in place of another one that is gone.
  const pixel = pixels?.find((p) => p.id === chosenPixel) ?? (!chosenPixel && pixels?.length === 1 ? pixels[0] : undefined);
  const [start, setStart] = useState(() => toZonedInput(new Date(), timeZone));
  const [end, setEnd] = useState('');
  const [countries, setCountries] = useState<string[]>(['IN']);
  const [ageMin, setAgeMin] = useState(18);
  const [ageMax, setAgeMax] = useState(65);
  const [gender, setGender] = useState<'all' | '1' | '2'>('all');
  const [primaryText, setPrimaryText] = useState('');
  const [headline, setHeadline] = useState('');
  const [description, setDescription] = useState('');
  const [linkUrl, setLinkUrl] = useState('');
  const [leadFormId, setLeadFormId] = useState('');
  const [cta, setCta] = useState('');
  const [whatsappNumber, setWhatsappNumber] = useState('');
  const [welcome, setWelcome] = useState('');
  const [image, setImage] = useState<UploadedImage | null>(null);
  const [format, setFormat] = useState<Format>('image');
  const [video, setVideo] = useState<{ id: string; name: string } | null>(null);
  const [videoUploading, setVideoUploading] = useState(false);
  const [cards, setCards] = useState<Card[]>(NO_CARDS);
  useHeldPictures([image, startFrom?.image, ...cards.map((c) => c.image)]);
  const [cardUploading, setCardUploading] = useState<number | null>(null);
  const [chosenPlacements, setPlacements] = useState<PlacementOption[]>([]);
  // Status only fits some goals; the choice is kept, so it is back when the goal is.
  const placements = statusFits(kind, sales) ? chosenPlacements : chosenPlacements.filter((p) => p !== 'whatsapp_status');
  const [interests, setInterests] = useState<TargetingChoice[]>([]);
  const [places, setPlaces] = useState<TargetingChoice[]>([]);
  const [languages, setLanguages] = useState<TargetingChoice[]>([]);
  const videoRef = useRef<HTMLInputElement>(null);
  const cardRef = useRef<HTMLInputElement>(null);
  const cardTarget = useRef<number | null>(null);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [earlier, setEarlier] = useState<{ id: string; name: string }[]>([]);
  const [tone, setTone] = useState<(typeof TONES)[number]>('direct');
  const [chosenShape, setShape] = useState<(typeof SHAPES)[number] | null>(null);
  const [aiCopyOpen, setAiCopyOpen] = useState(false);
  const [brief, setBrief] = useState('');
  const [variants, setVariants] = useState<{ primaryText: string; headline: string; description: string | null }[] | null>(null);
  const [aiBusy, setAiBusy] = useState<'copy' | 'image' | null>(null);
  const [aiImageOpen, setAiImageOpen] = useState(false);
  const [imagePrompt, setImagePrompt] = useState('');
  const [uploading, setUploading] = useState(false);
  const [forms, setForms] = useState<{ id: string; name: string | null; pageId?: string | null }[] | null>(null);
  const [formsFailed, setFormsFailed] = useState(false);
  const [formsTry, setFormsTry] = useState(0);
  const fileRef = useRef<HTMLInputElement>(null);
  const [audiences, setAudiences] = useState<{ id: string; name: string; adAccountId: string; kind: string }[] | null>(null);
  const [include, setInclude] = useState<string[]>([]);
  const [exclude, setExclude] = useState<string[]>([]);
  const [audiencesGone, setAudiencesGone] = useState(0);
  const [bidCap, setBidCap] = useState('');
  const [pages, setPages] = useState<AdPage[]>([]);
  const [chosenPage, setPageId] = useState('');
  // The connected Page until another one is chosen; a Page this login no longer manages is not kept.
  // With several logins on, a login can have several connected Pages: such a kind runs from any of them.
  const multi = accounts.some((a) => a.connectionId);
  const connectedOnly = CONNECTED_PAGE_KINDS.includes(kind);
  const { pageId, shownPageId } = pageChoice(pages, chosenPage, { multi, connectedOnly });
  const [templates, setTemplates] = useState<{ id: string; name: string; settings: SavedSetup }[]>([]);
  // An earlier ad being read; an answer that comes after another choice or a new opening is dropped.
  const [filling, setFilling] = useState(false);
  const fillSeq = useRef(0);
  const [templateName, setTemplateName] = useState('');
  const [savingTemplate, setSavingTemplate] = useState(false);
  const [leadFormOpen, setLeadFormOpen] = useState(false);
  /** Who should see it, as told to Khaga: shown where the people are chosen. */
  const [people, setPeople] = useState('');
  const ts = useTranslations('Ads.setups');
  const tAds = useTranslations('Ads');
  const currency = accounts.find((a) => a.adAccountId === account)?.currency ?? null;
  const accountAudiences = (audiences ?? []).filter((a) => a.adAccountId === account);
  // A form that is gone from the Page (an old setup or ad) is not kept.
  // A form works only on its own Page.
  const pageForms = multi ? forms?.filter((f) => !f.pageId || f.pageId === pageId) ?? null : forms;
  const formId = pageForms?.some((f) => f.id === leadFormId) ? leadFormId : '';

  // The Pages this login manages, the saved setups and the latest ads, once per opening.
  useEffect(() => {
    if (!open) return;
    let live = true;
    fillSeq.current += 1;
    setFilling(false);
    setPageId('');
    authFetch('/api/meta-ads/templates', { cache: 'no-store' })
      .then(async (res) => (res.ok ? ((await res.json()) as { templates: { id: string; name: string; settings: SavedSetup }[] }).templates : []))
      .then((list) => { if (live) setTemplates(list); })
      .catch(() => {});
    authFetch('/api/meta-ads/drafts', { cache: 'no-store' })
      .then(async (res) => (res.ok ? ((await res.json()) as { drafts: AdDraftDto[] }).drafts : []))
      .then((list) => { if (live) setEarlier(list.filter(startsNewAd).map((d) => ({ id: d.id, name: d.name }))); })
      .catch(() => {});
    return () => { live = false; };
  }, [open]);

  const applySetup = (setup: SavedSetup) => {
    const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
    if (setup.kind && KINDS.some((k) => k.kind === setup.kind)) {
      setKind(setup.kind);
      setAim(canSales && setup.sales ? 'sales' : 'visits');
      setChosenPixel(str(setup.sales?.pixelId) ?? '');
      setSalesEvent(SALES_EVENTS.find((e) => e === setup.sales?.event) ?? 'PURCHASE');
      if (setup.sales && !canSales) toast.warning(ts('salesOff'));
    }
    // An amount is only right in the currency it was typed in. An old setup has no ad account: it fits when all share one currency.
    const from = setup.adAccountId === undefined
      ? (new Set(accounts.map((a) => a.currency)).size === 1 ? currency : null)
      : accounts.find((a) => a.adAccountId === setup.adAccountId)?.currency ?? null;
    const sameMoney = from !== null && from === currency;
    const inTotal = canTotal && str(setup.totalBudget) !== undefined;
    if (str(setup.budget) !== undefined || inTotal) {
      setBudget(sameMoney ? amountText((inTotal ? setup.totalBudget : setup.budget)!, currency) : '');
      setBudgetKind(inTotal ? 'total' : 'daily');
      setRunTimes(inTotal && Array.isArray(setup.runTimes?.days) ? setup.runTimes : null);
    }
    if (str(setup.bidCap) !== undefined) setBidCap(sameMoney ? amountText(setup.bidCap!, currency) : '');
    if (Array.isArray(setup.countries)) setCountries(setup.countries.filter((c) => typeof c === 'string' && /^[A-Z]{2}$/.test(c)));
    if (typeof setup.ageMin === 'number') setAgeMin(Math.min(65, Math.max(18, setup.ageMin)));
    if (typeof setup.ageMax === 'number') setAgeMax(Math.min(65, Math.max(18, setup.ageMax)));
    if (setup.gender === 'all' || setup.gender === '1' || setup.gender === '2') setGender(setup.gender);
    if (str(setup.primaryText) !== undefined) setPrimaryText(setup.primaryText!);
    if (str(setup.headline) !== undefined) setHeadline(setup.headline!);
    if (str(setup.description) !== undefined) setDescription(setup.description!);
    if (str(setup.linkUrl) !== undefined) setLinkUrl(setup.linkUrl!);
    if (str(setup.cta) !== undefined) setCta(setup.cta!);
    if (str(setup.welcome) !== undefined) setWelcome(setup.welcome!);
    if (Array.isArray(setup.placements)) setPlacements(setup.placements.filter((p) => (PLACEMENT_OPTIONS as readonly string[]).includes(p)));
    if (Array.isArray(setup.interests)) setInterests(setup.interests);
    if (Array.isArray(setup.places)) setPlaces(setup.places);
    if (Array.isArray(setup.languages)) setLanguages(setup.languages);
    if (str(setup.whatsappNumber) !== undefined) setWhatsappNumber(setup.whatsappNumber!);
    if (str(setup.pageId) !== undefined) setPageId(setup.pageId!);
    const done = () => { if ((setup.budget || setup.totalBudget) && !sameMoney) toast.warning(ts('otherCurrency')); else toast.success(ts('applied')); };
    // A setup saved before these were kept says nothing about them: what is already chosen stays.
    if (setup.adAccountId === undefined) { done(); return; }
    // Pictures, the form and audiences belong to one ad account, and an audience can be gone since.
    const here = setup.adAccountId === account;
    const stored = (img: unknown): UploadedImage | null => {
      const i = img as Partial<StoredImage> | null | undefined;
      return here && i && typeof i.hash === 'string' && typeof i.url === 'string' && HTTPS.test(i.url) ? { hash: i.hash, url: i.url, preview: i.url } : null;
    };
    const kept = keptAudiences(setup, here ? accountAudiences.map((a) => a.id) : []);
    setInclude(kept.include);
    setExclude(kept.exclude);
    setAudiencesGone(kept.gone);
    setLeadFormId(here && str(setup.leadFormId) ? setup.leadFormId! : '');
    setFormat(setup.format === 'video' || setup.format === 'carousel' ? setup.format : 'image');
    setImage(stored(setup.image));
    setVideo(here && setup.video && typeof setup.video.id === 'string' ? setup.video : null);
    setCards(Array.isArray(setup.cards) && setup.cards.length >= 2
      ? setup.cards.slice(0, 10).map((c, i) => ({ key: i + 1, headline: str(c.headline) ?? '', description: str(c.description) ?? '', link: str(c.link) ?? '', image: stored(c.image) }))
      : NO_CARDS);
    done();
  };

  /** An earlier ad's choices, as the form keeps them. */
  const applyEarlier = async (id: string) => {
    const seq = (fillSeq.current += 1);
    setFilling(true);
    try {
      const res = await authFetch(`/api/meta-ads/drafts?setup=${encodeURIComponent(id)}`, { cache: 'no-store' });
      if (!res.ok) throw new Error();
      const { setup: s } = (await res.json()) as { setup: AdDraftSetup };
      if (seq !== fillSeq.current) return;
      const choice = (type: TargetingChoice['type'], key: string, label: string, countryCode: string | null = null): TargetingChoice =>
        ({ type, id: key, name: label, detail: null, countryCode, size: null });
      applySetup({
        kind: s.kind, budget: s.budget, totalBudget: s.totalBudget ?? undefined, runTimes: s.runTimes, bidCap: s.bidCap, countries: s.countries, ageMin: s.ageMin, ageMax: s.ageMax,
        gender: s.genders.length === 1 ? (String(s.genders[0]) as '1' | '2') : 'all',
        primaryText: s.primaryText, headline: s.headline ?? '', description: s.description ?? '', linkUrl: s.linkUrl ?? '',
        cta: s.kind === 'lead_form' || s.kind === 'website' ? s.cta : '', welcome: s.welcome ?? '', whatsappNumber: s.whatsappNumber ?? '',
        placements: s.placements, interests: s.interests.map((i) => choice('interest', i.id, i.name)),
        places: s.places.map((p) => choice(p.type, p.key, p.name, p.countryCode)),
        // Only a language's number is stored.
        languages: s.locales.map((n) => choice('locale', String(n), ts('language', { id: n }))),
        adAccountId: s.adAccountId, pageId: s.pageId, leadFormId: s.leadFormId ?? '', include: s.audienceIds, exclude: s.excludedAudienceIds, audiencesGone: s.audiencesGone,
        format: s.format, image: s.image, video: s.videoId ? { id: s.videoId, name: ts('sameVideo') } : null,
        cards: s.cards?.map((c) => ({ headline: c.headline ?? '', description: c.description ?? '', link: c.link ?? '', image: null })),
        sales: s.sales,
      });
    } catch {
      if (seq === fillSeq.current) toast.error(ts('earlierFailed'));
    } finally {
      if (seq === fillSeq.current) setFilling(false);
    }
  };

  const saveSetup = async () => {
    const keep = (img: UploadedImage | null): StoredImage | null => (img?.url ? { hash: img.hash, url: img.url } : null);
    const settings: SavedSetup = {
      // Amounts are kept as "1234.50", so a colleague with another number format reads the same amount.
      kind, sales: savedSales(sales, pixel?.id ?? chosenPixel, salesEvent), budget: total ? '' : plainAmount(budget, currency) || budget,
      ...(total ? { totalBudget: plainAmount(budget, currency) || budget, runTimes } : {}), bidCap: plainAmount(bidCap, currency) || bidCap, countries, ageMin, ageMax, gender, primaryText, headline, description, linkUrl, cta, welcome,
      placements, interests, places, languages, whatsappNumber, format,
      adAccountId: account, pageId, image: keep(image), video, leadFormId: formId, include, exclude,
      ...(format === 'carousel' ? { cards: cards.map((c) => ({ headline: c.headline, description: c.description, link: c.link, image: keep(c.image) })) } : {}),
    };
    setSavingTemplate(true);
    try {
      const res = await authFetch('/api/meta-ads/templates', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: templateName.trim(), settings }),
      });
      const body = (await res.json().catch(() => ({}))) as { template?: { id: string; name: string; settings: SavedSetup }; error?: string };
      if (!res.ok || !body.template) throw new Error(body.error ?? 'generic');
      setTemplates([...templates, body.template]);
      setTemplateName('');
      toast.success(ts('saved'));
    } catch (error) {
      const code = error instanceof Error ? error.message : 'generic';
      toast.error(ts.has(`errors.${code}`) ? ts(`errors.${code}`) : ts('errors.generic'));
    } finally {
      setSavingTemplate(false);
    }
  };

  // A fresh dialog each time it opens.
  useEffect(() => {
    if (!open) return;
    setStep('goal');
    setAccount(adAccountId ?? accounts.find((a) => a.isPrimary)?.adAccountId ?? accounts[0]?.adAccountId ?? '');
    // A start left in the past becomes now, as on the server, so the run and its total are not overstated.
    setStart((current) => {
      const at = fromZonedInput(current, timeZone);
      return at && at.getTime() > Date.now() ? current : toZonedInput(new Date(), timeZone);
    });
  }, [open, adAccountId, accounts, timeZone]);

  // After the reset above, so its own step stays. The media, link, button and name of an earlier ad do not carry over.
  const carried = useRef<AdStart | null>(null);
  useEffect(() => {
    carried.current = startFrom;
    if (!startFrom) return;
    setKind(startFrom.kind);
    setAim('visits');
    setChosenPixel('');
    setPrimaryText(startFrom.primaryText);
    setHeadline(startFrom.headline);
    setDescription(startFrom.kind === 'instagram_direct' ? '' : startFrom.description);
    setLinkUrl(startFrom.linkUrl);
    setCta('');
    setImagePrompt(startFrom.about);
    setFormat('image');
    setBudget(startFrom.budget);
    setBudgetKind('daily');
    setPeople(startFrom.people);
    setImage(startFrom.image);
    setVideo(null);
    setCards(NO_CARDS);
    setName('');
    const linked = startFrom.kind === 'website' ? HTTPS.test(startFrom.linkUrl.trim()) : startFrom.kind !== 'lead_form';
    // People told to Khaga in words still have to be chosen here.
    setStep(startFrom.people || !startFrom.budget ? 'audience' : startFrom.image && linked ? 'review' : 'ad');
  }, [startFrom]);

  // The Pages of the login; with several logins on, of the one that has the ad account.
  const pagesUrl = multi ? account && `/api/meta-ads/pages?adAccountId=${encodeURIComponent(account)}` : '/api/meta-ads/pages';
  useEffect(() => {
    if (!open || !pagesUrl) return;
    let live = true;
    if (multi) setPages([]);
    authFetch(pagesUrl, { cache: 'no-store' })
      .then(async (res) => (res.ok ? ((await res.json()) as { pages: AdPage[] }).pages : []))
      .then((list) => { if (live) setPages(list); })
      .catch(() => {});
    return () => { live = false; };
  }, [open, multi, pagesUrl]);

  useEffect(() => {
    if (!open || kind !== 'lead_form' || forms) return;
    setFormsFailed(false);
    authFetch('/api/meta-ads/leads/forms', { cache: 'no-store' })
      .then(async (res) => { if (!res.ok) throw new Error(); return ((await res.json()) as { forms: { id: string; name: string | null; pageId?: string | null }[] }).forms; })
      .then(setForms)
      .catch(() => setFormsFailed(true));
  }, [open, kind, forms, formsTry]);

  // The ad account's pixels, for an ad aimed at sales.
  useEffect(() => {
    if (!open || !sales || !account) return;
    let live = true;
    setPixelsOf(null);
    authFetch(`/api/meta-ads/pixels?adAccountId=${encodeURIComponent(account)}`, { cache: 'no-store' })
      .then(async (res) => { if (!res.ok) throw new Error(); return ((await res.json()) as { pixels: { id: string; name: string | null; lastFiredAt: string | null }[] }).pixels; })
      .then((list) => list.map((p) => ({ id: p.id, name: p.name, quiet: !p.lastFiredAt || Date.parse(p.lastFiredAt) < Date.now() - PIXEL_QUIET_MS })))
      .catch(() => null)
      .then((list) => { if (live) setPixelsOf({ account, list }); });
    return () => { live = false; };
  }, [open, sales, account, pixelTry]);

  // An earlier ad to try again: filled in once its ad account and the ready audiences are here.
  const retried = useRef<AdSeed | null>(null);
  useEffect(() => {
    if (!open || !seed || !('earlierId' in seed) || retried.current === seed || account !== seed.adAccountId || !audiences) return;
    retried.current = seed;
    setStep('ad');
    void applyEarlier(seed.earlierId);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `applyEarlier` is new on every render
  }, [open, seed, account, audiences]);

  // Ready audiences (Ads → Audiences) the ad can include or leave out.
  useEffect(() => {
    if (!open) return;
    authFetch('/api/meta-ads/audiences', { cache: 'no-store' })
      .then(async (res) => (res.ok ? ((await res.json()) as { audiences: { id: string; name: string; adAccountId: string; kind: string; status: string }[] }).audiences : []))
      .then((list) => setAudiences(list.filter((a) => a.status === 'ready')))
      .catch(() => setAudiences([]));
  }, [open]);
  useEffect(() => { setInclude([]); setExclude([]); }, [account]);
  // After that reset, so the audience stays chosen; it leaves with the window, so the next ad does not aim at it unseen.
  useEffect(() => {
    if (!open || !seed || !('audienceId' in seed) || account !== seed.adAccountId) return;
    setInclude([seed.audienceId]);
    setExclude([]);
    return () => setInclude((list) => list.filter((id) => id !== seed.audienceId));
  }, [open, seed, account]);
  useEffect(() => {
    if (!open || !seed || !('formId' in seed)) return;
    setKind('lead_form');
    setLeadFormId(seed.formId);
    // Read again: the form may be newer than the list.
    setForms(null);
    setStep('audience');
  }, [open, seed]);
  const toggle = (list: string[], set: (next: string[]) => void, other: string[], setOther: (next: string[]) => void, id: string) => {
    if (list.includes(id)) set(list.filter((x) => x !== id));
    else if (list.length < 10) { set([...list, id]); setOther(other.filter((x) => x !== id)); }
  };

  const bidCapMinor = useMemo(() => {
    if (!bidCap.trim() || !currency || !isCurrencyCode(currency)) return null;
    try {
      const minor = parseMoneyInput(bidCap, currency);
      return minor > 0 ? minor : null;
    } catch {
      return null;
    }
  }, [bidCap, currency]);
  const budgetMinor = useMemo(() => {
    if (!budget.trim() || !currency || !isCurrencyCode(currency)) return null;
    try {
      const minor = parseMoneyInput(budget, currency);
      return minor > 0 ? minor : null;
    } catch {
      return null;
    }
  }, [budget, currency]);

  const errorText = (code: unknown) => t(`errors.${typeof code === 'string' && ERRORS.has(code) ? code : 'generic'}`);

  const uploadImage = async (file: File): Promise<UploadedImage | null> => {
    if (!account) return null;
    if (!isAdPicture(file)) {
      toast.error(t('imageRules'));
      return null;
    }
    try {
      return await uploadAdImage(account, file);
    } catch (error) {
      toast.error(errorText(error instanceof Error ? error.message : null));
      return null;
    }
  };
  const upload = async (file: File) => {
    setUploading(true);
    const uploaded = await uploadImage(file);
    if (uploaded) setImage(uploaded);
    setUploading(false);
  };
  const uploadCard = async (key: number, file: File) => {
    setCardUploading(key);
    const uploaded = await uploadImage(file);
    if (uploaded) setCards((list) => list.map((c) => (c.key === key ? { ...c, image: uploaded } : c)));
    setCardUploading(null);
  };
  const uploadVideo = async (file: File) => {
    if (!account) return;
    if (!/^video\/(mp4|quicktime)$/.test(file.type) || file.size > MAX_VIDEO_BYTES) {
      toast.error(t('videoRules'));
      return;
    }
    setVideoUploading(true);
    try {
      const form = new FormData();
      form.set('file', file);
      form.set('adAccountId', account);
      const res = await authFetch('/api/meta-ads/videos', { method: 'POST', body: form });
      const body = (await res.json().catch(() => ({}))) as { id?: string; error?: string };
      if (!res.ok || !body.id) throw new Error(body.error ?? 'generic');
      setVideo({ id: body.id, name: file.name });
    } catch (error) {
      toast.error(errorText(error instanceof Error ? error.message : null));
    } finally {
      setVideoUploading(false);
    }
  };
  /** A library file goes to the ad account like one from the device, with the same checks. */
  const pickFromLibrary = async (media: PickedMedia) => {
    setLibraryOpen(false);
    const toVideo = format === 'video' && media.kind === 'video';
    const setBusyHere = toVideo ? setVideoUploading : setUploading;
    setBusyHere(true);
    try {
      const res = await authFetch(media.url);
      if (!res.ok) throw new Error();
      const file = new File([await res.blob()], media.filename, { type: media.content_type });
      await (toVideo ? uploadVideo(file) : upload(file));
    } catch {
      toast.error(errorText(null));
    } finally {
      setBusyHere(false);
    }
  };
  const aiError = (code: unknown) => t(`ai.errors.${typeof code === 'string' && AI_ERRORS.has(code) ? code : 'generic'}`);
  const writeCopy = async () => {
    if (!brief.trim()) return;
    setAiBusy('copy');
    try {
      const res = await authFetch('/api/meta-ads/ai', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'copy', kind, tone, brief: brief.trim() }),
      });
      const body = (await res.json().catch(() => ({}))) as { variants?: typeof variants; error?: string };
      if (!res.ok || !body.variants) throw new Error(body.error ?? 'generic');
      setVariants(body.variants);
    } catch (error) {
      toast.error(aiError(error instanceof Error ? error.message : null));
    } finally {
      setAiBusy(null);
    }
  };
  const applyVariant = (v: { primaryText: string; headline: string; description: string | null }) => {
    setPrimaryText(v.primaryText);
    setHeadline(v.headline);
    if (kind !== 'instagram_direct') setDescription(v.description ?? '');
    setAiCopyOpen(false);
  };
  const makeImage = async () => {
    if (!imagePrompt.trim() || !account) return;
    setAiBusy('image');
    try {
      setImage(await makeAdImage(account, imagePrompt.trim(), shape));
      setAiImageOpen(false);
    } catch (error) {
      toast.error(aiError(error instanceof Error ? error.message : null));
    } finally {
      setAiBusy(null);
    }
  };

  // Choices that no longer fit the goal fall away.
  useEffect(() => {
    if (!CAROUSEL_KINDS.includes(kind)) setFormat((current) => (current === 'carousel' ? 'image' : current));
  }, [kind]);
  // Uploads belong to one ad account's library; the ad the window was opened with brings its own.
  useEffect(() => { setImage(carried.current?.adAccountId === account ? carried.current.image : null); setVideo(null); setCards((list) => list.map((c) => ({ ...c, image: null }))); }, [account]);
  // 900 rupees is not 900 dollars: in another currency the amounts are typed again.
  const typedIn = useRef(currency);
  useEffect(() => {
    if (!currency) return;
    if (typedIn.current && typedIn.current !== currency) {
      const own = carried.current?.adAccountId === account ? carried.current.budget : '';
      setBudget(own);
      if (own) setBudgetKind('daily');
      setBidCap('');
    }
    typedIn.current = currency;
  }, [currency, account]);

  // The usual countries first, then every other one by name.
  const countryChoices = useMemo(() => {
    const named = (codes: string[]) => codes.map((c) => ({ value: c, label: countryName(locale, c) }));
    return [...named(COMMON_COUNTRIES), ...named(ALL_COUNTRIES.filter((c) => !COMMON_COUNTRIES.includes(c))).sort((a, b) => a.label.localeCompare(b.label, locale))];
  }, [locale]);

  // The schedule fields are wall-clock times in the workspace zone.
  const startAt = fromZonedInput(start, timeZone);
  const endAt = end ? fromZonedInput(end, timeZone) : null;
  const when = (at: Date) => formatWith(at, { dateStyle: 'medium', timeStyle: 'short' });
  // With an end date the whole spend is known before anything is published.
  const runDays = startAt && endAt && endAt > startAt ? Math.ceil((endAt.getTime() - startAt.getTime()) / 86_400_000) : null;
  const totalSpend = !total && runDays && budgetMinor !== null && currency
    ? t('totalSpend', { total: formatMoney(budgetMinor * runDays, currency), days: runDays }) : null;

  // Who sees the ad: sent when it is created, and to ask Meta how many people that is.
  const audience = {
    adAccountId: account, countries, ageMin, ageMax, genders: gender === 'all' ? [] : [Number(gender)],
    audienceIds: include, excludedAudienceIds: exclude, placements,
    interests: interests.map((i) => ({ id: i.id, name: i.name })),
    places: places.map((p) => ({ type: p.type, key: p.id, name: p.name, countryCode: p.countryCode })),
    locales: languages.map((l) => Number(l.id)),
  };
  const audienceKey = JSON.stringify(audience);
  // Kept with the audience it was asked for, so a changed audience never shows an old size.
  const [reach, setReach] = useState<{ key: string; estimate: { low: number; high: number } | null } | null>(null);
  const [reachBusy, setReachBusy] = useState(false);
  const checkReach = useCallback(async (quiet = false) => {
    setReachBusy(true);
    try {
      const res = await authFetch('/api/meta-ads/reach', { method: 'POST', headers: { 'content-type': 'application/json' }, body: audienceKey });
      const body = (await res.json().catch(() => ({}))) as { estimate?: { low: number; high: number } | null; error?: string };
      if (!res.ok || body.estimate === undefined) throw new Error(body.error ?? 'generic');
      setReach({ key: audienceKey, estimate: body.estimate });
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      if (!quiet) toast.error(t(`errors.${ERRORS.has(code) ? code : 'generic'}`));
    } finally {
      setReachBusy(false);
    }
  }, [audienceKey, t]);
  // Asked by itself once the choices rest, one time per audience; a failed try leaves the button.
  const askedReach = useRef('');
  const wantsReach = open && (step === 'audience' || step === 'review') && !!account && countries.length > 0 && ageMin <= ageMax;
  useEffect(() => {
    if (!wantsReach || askedReach.current === audienceKey) return;
    const timer = setTimeout(() => {
      askedReach.current = audienceKey;
      void checkReach(true);
    }, REACH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [wantsReach, audienceKey, checkReach]);
  // An unnamed ad is named after its type and start day.
  const goalTitle = sales ? t('aim.websiteSales') : t(`kinds.${kind === 'whatsapp' && placements.length === 1 && placements[0] === 'whatsapp_status' ? 'status' : kind}.title`);
  const autoName = [goalTitle, startAt && formatWith(startAt, { dateStyle: 'medium' })].filter(Boolean).join(' · ');
  const adName = name.trim() || autoName;
  const shownReach = reach?.key === audienceKey ? reach : null;

  const stepValid = adSectionsValid({
    account, name: adName, budgetMinor, countries, ageMin, ageMax, startAt, end, endAt, bidCap, bidCapMinor, total, runTimes, pixelMissing: sales && !pixel,
    primaryText, kind, linkUrl, leadFormId: formId, format, image, video,
    // Only a website ad's cards have links (submit drops the others').
    cards: kind === 'website' ? cards : cards.map((c) => ({ ...c, link: '' })),
  });

  // The button picked for one type of ad may not exist for another: then that type's first one.
  const adCta = kind === 'lead_form' || kind === 'website' ? (CTAS[kind].includes(cta) ? cta : CTAS[kind][0]) : undefined;
  const submit = async (publish: boolean) => {
    const cover = format === 'carousel' ? cards[0]?.image : image;
    if (!adReady(stepValid) || budgetMinor === null || !cover || !startAt) return;
    setBusy(true);
    try {
      const res = await authFetch('/api/meta-ads/drafts', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          action: 'create', ...audience, kind, name: adName,
          ...(sales && pixel ? { sales: { pixelId: pixel.id, event: salesEvent } } : {}),
          ...(total ? { lifetimeBudgetMinor: budgetMinor, runTimes } : { dailyBudgetMinor: budgetMinor }),
          startTime: startAt.toISOString(), endTime: endAt ? endAt.toISOString() : null,
          primaryText: primaryText.trim(), headline: headline.trim() || null, description: kind === 'instagram_direct' ? null : description.trim() || null,
          linkUrl: kind === 'website' ? linkUrl.trim() : null, leadFormId: kind === 'lead_form' ? formId : null,
          ctaType: adCta,
          imageHash: cover.hash, imageUrl: cover.url, whatsappNumber: kind === 'whatsapp' && whatsappNumber.trim() ? whatsappNumber.trim() : null,
          welcomeMessage: kind === 'whatsapp' && welcome.trim() ? welcome.trim() : null, publish,
          bidCapMinor: bidCap.trim() ? bidCapMinor : null,
          pageId: multi ? pageId || null : pageId && !connectedOnly && !pages.find((p) => p.id === pageId)?.connected ? pageId : null,
          format, videoId: format === 'video' ? video?.id : undefined,
          cards: format === 'carousel' ? cards.map((c) => ({
            imageHash: c.image!.hash, headline: c.headline.trim() || null, description: c.description.trim() || null,
            link: kind === 'website' && c.link.trim() ? c.link.trim() : null,
          })) : undefined,
        }),
      });
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(body.error ?? 'generic');
      toast.success(publish ? t('publishedToast') : t('createdToast'));
      onOpenChange(false);
      onCreated();
    } catch (error) {
      const code = error instanceof Error ? error.message : null;
      toast.error(errorText(total && code === 'over_budget_cap' ? 'over_total_cap' : code));
    } finally {
      setBusy(false);
    }
  };

  const advancedCount = include.length + exclude.length + places.length + interests.length + languages.length + (bidCap.trim() ? 1 : 0);
  // Where the ad shows: Meta's choice, WhatsApp Status (Instagram Stories always goes with it), or chosen places.
  const placeMode = placements.length === 0 ? 'automatic' : placements.length === 1 && placements[0] === 'whatsapp_status' ? 'status' : 'manual';
  const noStatusIn = placements.includes('whatsapp_status') ? countries.filter((c) => NO_STATUS_COUNTRIES.has(c)) : [];
  const previewCta = kind === 'whatsapp' ? tp('ctaWhatsapp') : kind === 'instagram_direct' || kind === 'messenger' ? tp('ctaMessage') : t(`ctas.${adCta}`);
  const bidCapBad = !!bidCap.trim() && (bidCapMinor === null || (budgetMinor !== null && bidCapMinor > budgetMinor));

  const at = SECTIONS.indexOf(step);
  const ready = adReady(stepValid);
  /** What section i still needs, as a message key, in the order its fields are on screen. */
  const missingIn = (i: number): string | null => {
    if (stepValid[i]) return null;
    if (i === 0) return account ? 'pixel' : 'account';
    if (i === 1) return countries.length === 0 ? 'country' : budgetMinor === null ? (total ? 'totalBudget' : 'budget') : bidCapBad ? 'cap' : runTimes?.days.length === 0 ? 'days'
      : runDays && neverRuns(runTimes, startAt, endAt) ? 'noScheduledTime' : 'dates';
    if (format === 'carousel' && !cards.every((c) => !!c.image)) return 'cards';
    if (format === 'video' && !(video && image)) return 'video';
    if (format === 'image' && !image) return 'image';
    if (!primaryText.trim()) return 'text';
    if (kind === 'website' && !HTTPS.test(linkUrl.trim())) return 'link';
    return kind === 'lead_form' && !formId ? 'form' : 'cardLink';
  };
  const missing = step === 'review' ? [0, 1, 2].map(missingIn).find(Boolean) : missingIn(at);
  const go = (next: Step) => {
    setStep(next);
    // The new step starts at its top, and the keyboard and screen reader start there too.
    requestAnimationFrame(() => {
      showStep(bodyRef.current);
    });
  };

  const endLabel = total ? tAds('manage.ends') : t('end');
  const goal = kind === 'whatsapp' && placeMode === 'status' ? 'status' : kind;
  // A Status ad is only a place: another type chosen after it goes back to Meta's own choice of places.
  const chooseGoal = (next: Kind | 'status') => {
    setKind(next === 'status' ? 'whatsapp' : next);
    if (next === 'status') setPlacements(['whatsapp_status']);
    else if (goal === 'status') setPlacements([]);
  };
  const shape = chosenShape ?? (placeMode === 'status' ? 'tall' : 'square');
  const goalNote = { whatsapp: 'whatsappNote', status: 'placements.statusOnlyHelp', instagram_direct: 'instagramNote', messenger: 'messengerNote', lead_form: null, website: null } as const;
  // Also on the last step: below the ad types it can be out of sight.
  const quietNote = sales && pixel?.quiet && (
    <p role="status" className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-[13px] text-amber-800 dark:text-amber-200">{t('aim.quiet')}</p>
  );
  const goalStep = (
    <div className="flex grow flex-col gap-4 [@media(max-height:680px)]:gap-3" data-testid="create-ad-section-goal">
      <h3 className="-mb-1.5 text-[15px] font-semibold text-foreground">{t('goal')}</h3>
      {/* The cards take the height a tall window has to spare, up to a point, and sit closer in a short one. */}
      <div role="radiogroup" aria-label={t('goal')} className="grid gap-2 @sm:max-h-[30rem] @sm:flex-1 @sm:grid-cols-2">
        {GOALS.map(({ goal: k, icon }) => (
          <GoalCard key={k} value={k} icon={icon} checked={goal === k} onChoose={() => chooseGoal(k)}
            title={t(`kinds.${k}.title`)} body={t(`kinds.${k}.body`)} />
        ))}
      </div>
      {canSales && kind === 'website' && (
        <div className="space-y-3" data-testid="create-ad-aim">
          <div className="space-y-1">
            <Label>{t('aim.title')}</Label>
            <SegmentedControl aria-label={t('aim.title')} value={aim} onValueChange={setAim}
              options={[{ value: 'visits', label: t('aim.visits') }, { value: 'sales', label: t('aim.sales') }]} />
          </div>
          {sales && pixels?.length === 0 && <p role="status" className="text-xs text-foreground/70">{t('aim.none')}</p>}
          {sales && pixels === null && (
            <p role="alert" className="flex flex-wrap items-center gap-x-2 text-xs text-destructive">
              {tAds('loadFailed')}
              <Button type="button" variant="link" size="sm" className="h-auto px-0 text-xs" onClick={() => setPixelTry((n) => n + 1)}>{tAds('retry')}</Button>
            </p>
          )}
          {sales && pixels?.length !== 0 && (
            <>
              <div className="grid gap-4 @sm:grid-cols-2">
                <div className="space-y-1">
                  <Label htmlFor="create-ad-pixel">{t('aim.pixel')}</Label>
                  <OptionSelect id="create-ad-pixel" value={pixel?.id ?? ''} onValueChange={setChosenPixel} disabled={!pixels}
                    placeholder={t(pixels === undefined ? 'aim.loading' : 'aim.choosePixel')}
                    options={(pixels ?? []).map((p) => ({ value: p.id, label: p.name ? `${p.name} · ${p.id}` : p.id }))} />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="create-ad-event">{t('aim.event')}</Label>
                  <OptionSelect id="create-ad-event" value={salesEvent} onValueChange={(v) => setSalesEvent(v as SalesEvent)}
                    options={SALES_EVENTS.map((e) => ({ value: e, label: t(`aim.events.${e}`) }))} />
                </div>
              </div>
              <p className="text-xs text-muted-foreground">{t('aim.help')}{salesEvent !== 'PURCHASE' && <> {t('aim.notPurchase')}</>}</p>
              {pixels && chosenPixel && !pixel && <p role="alert" className="text-xs text-destructive">{t('errors.pixel_not_available')}</p>}
              {quietNote}
            </>
          )}
        </div>
      )}
      {goalNote[goal] && <p className="-mt-1 text-xs text-muted-foreground">{t(goalNote[goal])}</p>}
      <div className="grid gap-4 empty:hidden @sm:grid-cols-2">
        {accounts.length > 1 && (
          <div className="space-y-1">
            <Label htmlFor="create-ad-account">{t('adAccount')}</Label>
            <OptionSelect id="create-ad-account" value={account} disabled={filling} onValueChange={setAccount}
              options={accounts.map((a) => ({ value: a.adAccountId, label: `${a.name ?? a.adAccountId}${a.currency ? ` · ${a.currency}` : ''}` }))} />
          </div>
        )}
        <PageField pages={pages} chosen={chosenPage} multi={multi} connectedOnly={connectedOnly} onChoose={setPageId} />
        {templates.length + earlier.length > 0 && (
          <div className="space-y-1" data-testid="create-ad-setups">
            <Label htmlFor="create-ad-setup">{ts('startFrom')}</Label>
            {/* An action picker: it fills in the chosen setup or ad and goes back to "Choose". */}
            <OptionSelect id="create-ad-setup" value="" placeholder={ts('choose')} disabled={filling || audiences === null}
              onValueChange={(id) => {
                const chosen = templates.find((x) => x.id === id);
                if (chosen) applySetup(chosen.settings);
                else void applyEarlier(id);
              }}
              options={[
                ...templates.map((x) => ({ value: x.id, label: x.name, group: ts('groupSaved') })),
                ...earlier.map((x) => ({ value: x.id, label: x.name, group: ts('groupEarlier') })),
              ]} />
          </div>
        )}
      </div>
    </div>
  );

  // Meta's audience size: the answer, a spinner while asking, or the button to ask (again).
  const reachValue = shownReach
    ? (shownReach.estimate
      ? t('reach.range', { low: shownReach.estimate.low.toLocaleString(), high: shownReach.estimate.high.toLocaleString() })
      : t('reach.none'))
    : reachBusy ? <Loader2 className="size-4 animate-spin text-muted-foreground" aria-label={t('reach.title')} />
    : <Button type="button" variant="ghost" size="sm" onClick={() => void checkReach()} disabled={!account || countries.length === 0}>{t('reach.check')}</Button>;

  const ageOptions = AGES.map((n) => ({ value: String(n), label: n === 65 ? '65+' : String(n) }));
  const audienceStep = (
    <div className="space-y-6" data-testid="create-ad-section-audience">
      <AudiencesGone count={audiencesGone} />
      <section className="space-y-4">
        <div className="flex min-h-8 flex-wrap items-center justify-between gap-x-4 gap-y-1" aria-live="polite" data-testid="create-ad-reach">
          <h3 className="text-[15px] font-semibold text-foreground">{t('peopleTitle')}</h3>
          <div className="text-[13px] text-foreground/70">{reachValue}</div>
        </div>
        {people && <p className="rounded-xl bg-muted px-3.5 py-2.5 text-[13px] text-foreground wrap-break-word" data-testid="create-ad-people">{t('peopleAsked', { people })}</p>}
        <div className="space-y-1.5">
          <Label htmlFor="create-ad-country">{t('countries')}</Label>
          <div className="flex flex-wrap items-center gap-2">
            {countries.map((c) => (
              <button key={c} type="button" onClick={() => setCountries(countries.filter((x) => x !== c))}
                aria-label={t('removeCountry', { country: countryName(locale, c) })}
                className="inline-flex min-h-8 items-center gap-1.5 rounded-full bg-primary/10 px-3 text-[13px] font-medium text-primary outline-none hover:bg-primary/20 focus-visible:ring-3 focus-visible:ring-ring/50 pointer-coarse:min-h-11">
                {countryName(locale, c)} <X className="size-3.5" aria-hidden />
              </button>
            ))}
            <OptionSelect id="create-ad-country" fit value="" placeholder={t('addCountry')} disabled={countries.length >= 25}
              onValueChange={(c) => setCountries([...countries, c])}
              options={countryChoices.filter((o) => !countries.includes(o.value))} />
          </div>
        </div>
        <div className="grid gap-4 @lg:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor="create-ad-age-min">{t('age')}</Label>
            <div className="flex items-center gap-2">
              <OptionSelect id="create-ad-age-min" aria-label={t('ageFrom')} value={String(ageMin)} options={ageOptions}
                onValueChange={(v) => { setAgeMin(Number(v)); if (Number(v) > ageMax) setAgeMax(Number(v)); }} />
              <span className="shrink-0 text-muted-foreground">{t('ageJoin')}</span>
              <OptionSelect id="create-ad-age-max" aria-label={t('ageTo')} value={String(ageMax)} options={ageOptions}
                onValueChange={(v) => { setAgeMax(Number(v)); if (Number(v) < ageMin) setAgeMin(Number(v)); }} />
            </div>
          </div>
          <div className="space-y-1">
            <Label>{t('gender')}</Label>
            <SegmentedControl aria-label={t('gender')} value={gender} onValueChange={setGender}
              options={[{ value: 'all', label: t('genders.all') }, { value: '1', label: t('genders.men') }, { value: '2', label: t('genders.women') }]} />
          </div>
        </div>
        <div className="space-y-1.5" data-testid="create-ad-placements">
          <Label htmlFor="create-ad-places-mode">{t('placements.title')}</Label>
          <OptionSelect id="create-ad-places-mode" value={placeMode}
            onValueChange={(mode) => {
              if (mode !== placeMode) setPlacements(mode === 'automatic' ? [] : mode === 'status' ? ['whatsapp_status'] : ['facebook', 'instagram']);
            }}
            options={(['automatic', 'status', 'manual'] as const).filter((m) => m !== 'status' || statusFits(kind, sales))
              .map((m) => ({ value: m, label: t(m === 'status' ? 'placements.statusOnly' : `placements.${m}`) }))} />
          {placeMode === 'automatic' && <p className="text-xs text-muted-foreground">{t('placements.automaticHelp')}</p>}
          {placeMode === 'status' && (
            <div className="space-y-1 text-xs text-muted-foreground" data-testid="create-ad-status-only">
              {goal !== 'status' && <p>{t('placements.statusOnlyHelp')}</p>}
              <p>{t('placements.statusTips.where')}</p>
            </div>
          )}
          {placeMode === 'manual' && (
            <>
              <div className="flex flex-wrap gap-1.5">
                {PLACEMENT_OPTIONS.filter((p) => p !== 'whatsapp_status' || statusFits(kind, sales)).map((p) => (
                  <button key={p} type="button" aria-pressed={placements.includes(p)}
                    // One place besides Status stays: with none Meta would decide, and Status alone is the choice above.
                    disabled={placements.includes(p) && !placements.some((x) => x !== p && x !== 'whatsapp_status')}
                    onClick={() => setPlacements(placements.includes(p) ? placements.filter((x) => x !== p) : [...placements, p])}
                    className={chip(placements.includes(p))}>
                    {t(`placements.${p}`)}
                  </button>
                ))}
              </div>
              <p className="text-xs text-muted-foreground">{t(placements.includes('whatsapp_status') ? 'placements.statusHelp' : 'placements.manualHelp')}</p>
            </>
          )}
          {placements.includes('whatsapp_status') && (ageMin > 18 || ageMax < 65) && (
            <p className="text-xs text-muted-foreground">{t('placements.statusAges')}</p>
          )}
          {noStatusIn.length > 0 && <p role="alert" className="text-xs text-destructive">{t('placements.statusNotIn', { countries: noStatusIn.map((c) => countryName(locale, c)).join(', ') })}</p>}
        </div>
      </section>

      <section className="space-y-4 border-t border-separator pt-5">
        <h3 className="text-[15px] font-semibold text-foreground">{t('budgetTitle')}</h3>
        {canTotal && (
          <SegmentedControl aria-label={t('budgetTitle')} wrap value={budgetKind}
            // An amount for the whole run is not one for a day: it is typed again.
            onValueChange={(kind) => { if (kind !== budgetKind) { setBudgetKind(kind); setBudget(''); } }}
            options={[{ value: 'daily', label: t('dailyBudgetPlain') }, { value: 'total', label: t('totalBudgetPlain') }]} />
        )}
        <div className="grid gap-4 @md:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor="create-ad-budget">{t(total ? 'totalBudget' : 'dailyBudget', { currency: currency ?? '' })}</Label>
            <Input id="create-ad-budget" inputMode="decimal" className="min-h-9" value={budget} onChange={(e) => setBudget(e.target.value)} placeholder="500" />
            {budget && budgetMinor === null && <p className="text-xs text-destructive">{t('budgetInvalid')}</p>}
          </div>
          <div className="space-y-1">
            <Label htmlFor="create-ad-start">{t('start')}</Label>
            <DatePicker id="create-ad-start" time label={t('start')} value={start} onChange={setStart} variant="field" />
          </div>
          <div className="space-y-1">
            <Label htmlFor="create-ad-end">{endLabel}</Label>
            <DatePicker id="create-ad-end" time label={endLabel} value={end} min={start} onChange={setEnd} variant="field" />
          </div>
          <p className="text-xs text-muted-foreground @md:pt-8" data-testid="create-ad-total">{totalSpend ?? t(total ? 'endHintTotal' : 'endHint')}</p>
        </div>
        {total && (
          <div className="space-y-3" data-testid="create-ad-hours">
            <label className="flex items-start gap-2 text-sm text-foreground">
              <Checkbox className="mt-0.5" checked={!!runTimes}
                onCheckedChange={(on) => setRunTimes(on === true ? { days: [1, 2, 3, 4, 5], fromHour: 9, toHour: 18 } : null)} />
              <span>{t('hours')}</span>
            </label>
            {runTimes && (
              <>
                <div role="group" aria-label={t('days')} className="flex flex-wrap gap-1.5">
                  {weekDays(locale).map((day) => {
                    const on = runTimes.days.includes(day);
                    return (
                      <button key={day} type="button" aria-pressed={on} className={chip(on)}
                        onClick={() => setRunTimes({ ...runTimes, days: on ? runTimes.days.filter((d) => d !== day) : [...runTimes.days, day].sort() })}>
                        {dayName(locale, day)}
                      </button>
                    );
                  })}
                </div>
                <div className="grid grid-cols-2 gap-4">
                  <div className="space-y-1">
                    <Label htmlFor="create-ad-from-hour">{tAds('leads.from')}</Label>
                    <OptionSelect id="create-ad-from-hour" value={String(runTimes.fromHour)}
                      onValueChange={(v) => setRunTimes({ ...runTimes, fromHour: Number(v), toHour: Math.max(Number(v) + 1, runTimes.toHour) })}
                      options={Array.from({ length: 24 }, (_, h) => ({ value: String(h), label: hourName(locale, h) }))} />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="create-ad-to-hour">{tAds('leads.to')}</Label>
                    <OptionSelect id="create-ad-to-hour" value={String(runTimes.toHour)} onValueChange={(v) => setRunTimes({ ...runTimes, toHour: Number(v) })}
                      options={Array.from({ length: 24 - runTimes.fromHour }, (_, i) => runTimes.fromHour + 1 + i).map((h) => ({ value: String(h), label: hourName(locale, h) }))} />
                  </div>
                </div>
                <p className="text-xs text-muted-foreground">{t('hoursHelp')}</p>
              </>
            )}
          </div>
        )}
      </section>

      <Disclosure title={t('moreOptions')} hint={advancedCount ? t('moreTargetingCount', { count: advancedCount }) : t('moreAudienceHint')}
        startOpen={advancedCount > 0} testId="create-ad-more">
        {accountAudiences.length > 0 && (
          <div className="space-y-3" data-testid="create-ad-audiences">
            {([['include', include, setInclude, exclude, setExclude], ['exclude', exclude, setExclude, include, setInclude]] as const).map(([which, list, set, other, setOther]) => (
              <div key={which} className="space-y-1.5">
                <p className="text-sm font-medium text-foreground">{t(which === 'include' ? 'audiencesInclude' : 'audiencesExclude')}</p>
                <div className="flex flex-wrap gap-1.5">
                  {accountAudiences.map((a) => (
                    <button key={a.id} type="button" aria-pressed={list.includes(a.id)}
                      onClick={() => toggle(list, set, other, setOther, a.id)}
                      className={chip(list.includes(a.id), which === 'exclude')}>
                      {a.name}
                    </button>
                  ))}
                </div>
              </div>
            ))}
            <p className="text-xs text-muted-foreground">{t('audiencesHelp')}</p>
          </div>
        )}
        <TargetingPicker adAccountId={multi ? account : undefined} id="create-ad-places" type="place" label={t('targeting.places')} help={t('targeting.placesHelp')} max={25}
          chosen={places} onAdd={(c) => setPlaces([...places, c])} onRemove={(c) => setPlaces(places.filter((x) => x !== c))} />
        <TargetingPicker adAccountId={multi ? account : undefined} id="create-ad-interests" type="interest" label={t('targeting.interests')} help={t('targeting.interestsHelp')} max={25}
          chosen={interests} onAdd={(c) => setInterests([...interests, c])} onRemove={(c) => setInterests(interests.filter((x) => x !== c))} />
        <TargetingPicker adAccountId={multi ? account : undefined} id="create-ad-languages" type="locale" label={t('targeting.languages')} max={10}
          chosen={languages} onAdd={(c) => setLanguages([...languages, c])} onRemove={(c) => setLanguages(languages.filter((x) => x !== c))} />
        <div className="space-y-1">
          <Label htmlFor="create-ad-bid-cap">{t('bidCap', { currency: currency ?? '' })}</Label>
          <Input id="create-ad-bid-cap" inputMode="decimal" value={bidCap} onChange={(e) => setBidCap(e.target.value)} placeholder={t('bidCapPlaceholder')} />
          <p className={cn('text-xs', bidCapBad ? 'text-destructive' : 'text-muted-foreground')}>{t(!bidCapBad ? 'bidCapHelp' : total ? 'bidCapInvalidTotal' : 'bidCapInvalid')}</p>
        </div>
      </Disclosure>
    </div>
  );

  const libraryButton = (
    <Button type="button" variant="outline" size="sm" aria-expanded={libraryOpen} disabled={!account || uploading || videoUploading} onClick={() => setLibraryOpen(!libraryOpen)}>
      <Images className="size-3.5" /> {t('fromLibrary')}
    </Button>
  );
  const adStep = (
    <div className="space-y-5" data-testid="create-ad-section-ad">
      <div className="space-y-3">
        <div data-testid="create-ad-format">
          <SegmentedControl aria-label={t('format.title')} value={format} onValueChange={setFormat}
            options={(['image', 'video', 'carousel'] as const).filter((f) => f !== 'carousel' || CAROUSEL_KINDS.includes(kind))
              .map((f) => ({ value: f, label: t(`format.${f}`) }))} />
        </div>
        {format === 'video' && (
          <MediaPick title={t('video')} help={t('videoRules')} action={video ? video.name : t('uploadVideo')} icon={Film} busy={videoUploading}
            label={videoUploading ? t('videoUploading') : undefined}
            disabled={videoUploading || !account} onPick={() => videoRef.current?.click()}>
            {libraryButton}
          </MediaPick>
        )}
        {format !== 'carousel' && (
          <MediaPick title={t(format === 'video' ? 'thumbnail' : 'image')} help={t(placeMode === 'status' ? 'placements.statusTips.shape' : 'imageRules')} action={t('uploadImage')} icon={ImagePlus} busy={uploading}
            src={image?.preview} alt={t('imageAlt')} label={image ? t('replaceImage') : t('uploadImage')}
            disabled={uploading || !account} onPick={() => fileRef.current?.click()}>
            {format === 'image' && (
              <div className="flex flex-wrap gap-2">
                {libraryButton}
                {!aiImageOpen && (
                  <button type="button" data-ai="" data-testid="create-ad-ai-image" onClick={() => setAiImageOpen(true)} className={AI_PILL}>
                    <AiSparkles className="size-3.5" /> {t('ai.makeImage')}
                  </button>
                )}
              </div>
            )}
          </MediaPick>
        )}
        {placeMode === 'status' && format !== 'image' && <p className="text-xs text-muted-foreground">{t(`placements.statusTips.${format === 'video' ? 'video' : 'shape'}`)}</p>}
        {format !== 'carousel' && libraryOpen && (
          <div className="flex max-h-96 flex-col rounded-2xl border border-separator p-3" data-testid="create-ad-library">
            <MediaLibraryBrowser key={format} mode="pick" initialKind={format} onPick={(media) => void pickFromLibrary(media)} />
          </div>
        )}
        {format === 'image' && aiImageOpen && (
          <div className="space-y-2 rounded-2xl p-3" data-ai={aiBusy === 'image' ? 'busy' : ''} data-testid="create-ad-ai-image">
            <Label htmlFor="create-ad-image-prompt">{t('ai.imagePrompt')}</Label>
            <Textarea id="create-ad-image-prompt" rows={2} maxLength={1000} value={imagePrompt}
              onChange={(e) => setImagePrompt(e.target.value)} placeholder={t('ai.imagePromptPlaceholder')} />
            <SegmentedControl aria-label={t('ai.shape')} value={shape} onValueChange={setShape} options={SHAPES.map((s) => ({ value: s, label: t(`ai.shapes.${s}`) }))} />
            <div className="flex flex-wrap gap-2">
              <Button type="button" size="sm" data-ai={aiBusy === 'image' ? 'busy' : ''} onClick={() => void makeImage()} disabled={!imagePrompt.trim() || aiBusy !== null}>
                <AiSparkles className="size-4" /> {t('ai.generateImage')}
              </Button>
              <Button type="button" size="sm" variant="ghost" onClick={() => setAiImageOpen(false)}>{t('ai.close')}</Button>
            </div>
            <p className="text-xs text-muted-foreground">{t('ai.imageHelp')}</p>
          </div>
        )}
        <input ref={videoRef} type="file" accept="video/mp4,video/quicktime" className="hidden"
          onChange={(e) => { const f = e.target.files?.[0]; if (f) void uploadVideo(f); e.target.value = ''; }} />
        <input ref={fileRef} type="file" accept="image/jpeg,image/png" className="hidden"
          onChange={(e) => { const f = e.target.files?.[0]; if (f) void upload(f); e.target.value = ''; }} />
        {format === 'carousel' && (
          <div className="space-y-3" data-testid="create-ad-cards">
            <ol className="grid gap-3 sm:grid-cols-2">
              {cards.map((c, i) => (
                <li key={c.key} className="space-y-2 rounded-xl border border-border p-3">
                  <div className="flex min-h-8 items-center justify-between">
                    <span className="text-xs font-medium text-muted-foreground">{t('cards.card', { n: i + 1 })}</span>
                    {cards.length > 2 && (
                      <Button type="button" size="icon-sm" variant="ghost" aria-label={t('cards.remove', { n: i + 1 })}
                        onClick={() => setCards(cards.filter((x) => x.key !== c.key))}><Trash2 className="size-4" /></Button>
                    )}
                  </div>
                  <button type="button" disabled={cardUploading !== null || !account}
                    onClick={() => { cardTarget.current = c.key; cardRef.current?.click(); }}
                    aria-label={c.image ? t('replaceImage') : t('uploadImage')}
                    className={cn(DROP, 'aspect-square w-full rounded-lg')}>
                    {cardUploading === c.key ? <Loader2 className="size-5 animate-spin" />
                      // A local preview of the chosen file (blob: URL).
                      // eslint-disable-next-line @next/next/no-img-element
                      : c.image ? <img src={safePictureUrl(c.image.preview)} alt={t('imageAlt')} className="size-full object-cover" />
                      : <span className="flex flex-col items-center gap-1 text-xs"><ImagePlus className="size-5" />{t('uploadImage')}</span>}
                  </button>
                  <Input aria-label={t('cards.headline', { n: i + 1 })} placeholder={t('headline')} value={c.headline} maxLength={255}
                    onChange={(e) => setCards(cards.map((x) => (x.key === c.key ? { ...x, headline: e.target.value } : x)))} />
                  <Input aria-label={t('cards.description', { n: i + 1 })} placeholder={t('descriptionField')} value={c.description} maxLength={255}
                    onChange={(e) => setCards(cards.map((x) => (x.key === c.key ? { ...x, description: e.target.value } : x)))} />
                  {kind === 'website' && (
                    <Input type="url" aria-label={t('cards.link', { n: i + 1 })} placeholder={t('cards.linkPlaceholder')} value={c.link}
                      onChange={(e) => setCards(cards.map((x) => (x.key === c.key ? { ...x, link: e.target.value } : x)))} />
                  )}
                </li>
              ))}
            </ol>
            <input ref={cardRef} type="file" accept="image/jpeg,image/png" className="hidden"
              onChange={(e) => { const f = e.target.files?.[0]; if (f && cardTarget.current !== null) void uploadCard(cardTarget.current, f); e.target.value = ''; }} />
            <div className="flex flex-wrap items-center gap-3">
              {cards.length < 10 && (
                <Button type="button" size="sm" variant="outline"
                  onClick={() => setCards([...cards, { key: Math.max(...cards.map((x) => x.key)) + 1, image: null, headline: '', description: '', link: '' }])}>
                  <Plus className="size-4" /> {t('cards.add')}
                </Button>
              )}
              <p className="min-w-0 flex-1 basis-48 text-xs text-muted-foreground">{t('cards.help')}</p>
            </div>
          </div>
        )}
      </div>

      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Label htmlFor="create-ad-text">{t('primaryText')}</Label>
          {!aiCopyOpen && (
            <button type="button" data-ai="" data-testid="create-ad-ai-copy" onClick={() => setAiCopyOpen(true)} className={AI_PILL}>
              <AiSparkles className="size-3.5" /> {t('ai.writeCopy')}
            </button>
          )}
        </div>
        {aiCopyOpen && (
          <div className="space-y-2 rounded-2xl p-3" data-ai={aiBusy === 'copy' ? 'busy' : ''} data-testid="create-ad-ai-copy">
            <Label htmlFor="create-ad-brief">{t('ai.brief')}</Label>
            <Textarea id="create-ad-brief" rows={2} maxLength={1000} value={brief} onChange={(e) => setBrief(e.target.value)} placeholder={t('ai.briefPlaceholder')} />
            <SegmentedControl aria-label={t('ai.tone')} value={tone} onValueChange={setTone} options={TONES.map((s) => ({ value: s, label: t(`ai.tones.${s}`) }))} />
            <div className="flex flex-wrap gap-2">
              <Button type="button" size="sm" data-ai={aiBusy === 'copy' ? 'busy' : ''} onClick={() => void writeCopy()} disabled={!brief.trim() || aiBusy !== null}>
                <AiSparkles className="size-4" /> {variants ? t('ai.again') : t('ai.generate')}
              </Button>
              <Button type="button" size="sm" variant="ghost" onClick={() => setAiCopyOpen(false)}>{t('ai.close')}</Button>
            </div>
            {variants && (
              <ul className="space-y-2">
                {variants.map((v, i) => (
                  <li key={i} className="rounded-lg border border-border bg-card p-2.5 text-sm">
                    <p className="font-medium text-foreground">{v.headline}</p>
                    <p className="mt-0.5 whitespace-pre-line text-muted-foreground">{v.primaryText}</p>
                    <Button type="button" size="sm" variant="outline" className="mt-2" onClick={() => applyVariant(v)}>{t('ai.use')}</Button>
                  </li>
                ))}
              </ul>
            )}
            <p className="text-xs text-muted-foreground">{t('ai.copyHelp')}</p>
          </div>
        )}
        <Textarea id="create-ad-text" value={primaryText} maxLength={2000} rows={4} onChange={(e) => setPrimaryText(e.target.value)} placeholder={t('primaryTextPlaceholder')} />
      </div>
      <div className="space-y-1">
        <Label htmlFor="create-ad-headline">{t('headline')}</Label>
        <Input id="create-ad-headline" value={headline} maxLength={255} onChange={(e) => setHeadline(e.target.value)} />
      </div>
      {(kind === 'lead_form' || kind === 'website') && (
        <div className="grid gap-4 @md:grid-cols-2">
          {kind === 'website' ? (
            <div className="space-y-1">
              <Label htmlFor="create-ad-link">{t('linkUrl')}</Label>
              <Input id="create-ad-link" type="url" value={linkUrl} onChange={(e) => setLinkUrl(e.target.value)} placeholder="https://" />
            </div>
          ) : (
            <div className="space-y-1.5">
              <Label htmlFor="create-ad-form">{t('leadForm')}</Label>
              <OptionSelect id="create-ad-form" value={formId} onValueChange={setLeadFormId}
                placeholder={forms === null && !formsFailed ? t('loadingForms') : t('chooseForm')}
                options={(pageForms ?? []).map((f) => ({ value: f.id, label: f.name ?? f.id }))} />
              {pageForms !== null && pageForms.length === 0 && <p className="text-xs text-muted-foreground">{t('noForms')}</p>}
              {multi && !formId && forms?.some((f) => f.id === leadFormId) && <p role="status" className="text-xs text-muted-foreground">{t('formOtherPage')}</p>}
              {forms === null && formsFailed && (
                <p role="alert" className="flex flex-wrap items-center gap-x-2 text-xs text-destructive">
                  {tAds('loadFailed')}
                  <Button type="button" variant="link" size="sm" className="h-auto px-0 text-xs" onClick={() => setFormsTry((n) => n + 1)}>{tAds('retry')}</Button>
                </p>
              )}
              <Button type="button" variant="outline" size="sm" onClick={() => setLeadFormOpen(true)} data-testid="create-ad-new-form">
                <Plus className="size-3.5" /> {t('newForm')}
              </Button>
            </div>
          )}
          <div className="space-y-1">
            <Label htmlFor="create-ad-cta">{t('cta')}</Label>
            <OptionSelect id="create-ad-cta" value={adCta ?? ''} onValueChange={setCta}
              options={CTAS[kind].map((c) => ({ value: c, label: t(`ctas.${c}`) }))} />
          </div>
        </div>
      )}
      {kind !== 'instagram_direct' && (
        <Disclosure title={t('moreOptions')} hint={t(kind === 'whatsapp' ? 'moreAdHint' : 'moreAdHintShort')}
          startOpen={!!description || (kind === 'whatsapp' && !!(whatsappNumber || welcome))}>
          <div className="space-y-1">
            <Label htmlFor="create-ad-description">{t('descriptionField')}</Label>
            <Input id="create-ad-description" value={description} maxLength={255} onChange={(e) => setDescription(e.target.value)} />
          </div>
          {kind === 'whatsapp' && (
            <>
              <div className="space-y-1">
                <Label htmlFor="create-ad-wa">{t('whatsappNumber')}</Label>
                <Input id="create-ad-wa" value={whatsappNumber} onChange={(e) => setWhatsappNumber(e.target.value)} placeholder="+91 98765 43210" />
                <p className="text-xs text-muted-foreground">{t('whatsappNumberHint')}</p>
              </div>
              <div className="space-y-1">
                <Label htmlFor="create-ad-welcome">{t('welcome')}</Label>
                <Input id="create-ad-welcome" value={welcome} maxLength={300} onChange={(e) => setWelcome(e.target.value)} placeholder={t('welcomePlaceholder')} />
              </div>
            </>
          )}
        </Disclosure>
      )}
    </div>
  );

  const reviewRows: [string, ReactNode][] = [
    [t('goalPlain'), goalTitle],
    ...(sales && pixel ? [[t('aim.pixel'), `${pixel.name ?? pixel.id} · ${t(`aim.events.${salesEvent}`)}`] as [string, string]] : []),
    [t('adAccount'), accounts.find((a) => a.adAccountId === account)?.name ?? account],
    ...(pages.length > 1 ? [[t('page'), pages.find((p) => p.id === shownPageId)?.name ?? pageName ?? '-'] as [string, string]] : []),
    [t(total ? 'totalBudgetPlain' : 'dailyBudgetPlain'), budgetMinor !== null && currency ? formatMoney(budgetMinor, currency) : '-'],
    ...(bidCap.trim() ? [[t('bidCapPlain'), `${bidCap} ${currency ?? ''}`] as [string, string]] : []),
    [t('schedule'), <>{startAt ? when(startAt) : ''}{endAt ? ` – ${when(endAt)}` : ` · ${t('noEnd')}`}{totalSpend && <span className="block text-xs font-normal text-muted-foreground">{totalSpend}</span>}{runTimes && <span className="block text-xs font-normal text-muted-foreground">{runTimesText(locale, runTimes)}<span className="block">{t('hoursHelp')}</span></span>}</>],
    [t('audience'), `${countries.map((c) => countryName(locale, c)).join(', ')} · ${ageMin}–${ageMax === 65 ? '65+' : ageMax}${gender === 'all' ? '' : ` · ${t(gender === '1' ? 'genders.men' : 'genders.women')}`}`],
    [t('placements.title'), placeMode === 'automatic' ? t('placements.automatic') : placeMode === 'status' ? t('placements.statusOnly') : placements.map((p) => t(`placements.${p}`)).join(', ')],
    [t('format.title'), format === 'video' && video ? `${t('format.video')} · ${video.name}` : format === 'carousel' ? t('cards.title', { count: cards.length }) : t('format.image')],
    ...([['places', places], ['interests', interests], ['languages', languages]] as const)
      .filter(([, list]) => list.length > 0).map(([key, list]) => [t(`targeting.${key}`), list.map((p) => p.name).join(', ')] as [string, string]),
    ...(include.length || exclude.length ? [[t('audiencesReview'), [
      ...include.map((id) => accountAudiences.find((a) => a.id === id)?.name ?? id),
      ...exclude.map((id) => `− ${accountAudiences.find((a) => a.id === id)?.name ?? id}`),
    ].join(', ')] as [string, string]] : []),
    [t('reach.title'), reachValue],
  ];
  const reviewStep = (
    <div className="space-y-5" data-testid="create-ad-section-review">
      <AudiencesGone count={audiencesGone} />
      {quietNote}
      <div className="space-y-1">
        <Label htmlFor="create-ad-name">{t('name')}</Label>
        <Input id="create-ad-name" value={name} maxLength={200} onChange={(e) => setName(e.target.value)} placeholder={autoName} />
        <p className="text-xs text-muted-foreground">{t('nameHelp')}</p>
      </div>
      <div className="overflow-hidden rounded-xl border border-separator bg-grouped-surface text-sm">
        <dl className="divide-y divide-separator">
          {reviewRows.map(([label, value]) => (
            <div key={label} className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-0.5 px-4 py-2.5">
              <dt className="text-muted-foreground">{label}</dt>
              <dd className="min-w-0 font-medium wrap-break-word text-foreground sm:text-end">{value}</dd>
            </div>
          ))}
        </dl>
      </div>
      <p className="text-xs text-muted-foreground">{t(total ? 'reviewNoteTotal' : 'reviewNote')}</p>
      <div className="flex flex-wrap items-center gap-2" data-testid="create-ad-save-setup">
        <Input aria-label={ts('name')} value={templateName} maxLength={100} onChange={(e) => setTemplateName(e.target.value)}
          placeholder={ts('namePlaceholder')} className="min-w-0 flex-1 basis-40" />
        <Button type="button" variant="outline" disabled={!templateName.trim() || savingTemplate} onClick={() => void saveSetup()}>
          {savingTemplate ? <Loader2 className="size-3.5 animate-spin" /> : <Bookmark className="size-3.5" />} {ts('save')}
        </Button>
      </div>
    </div>
  );
  return (
    <Sheet open={open} onOpenChange={(next) => { if (!busy) onOpenChange(next); }}>
      <SheetContent data-support-area="ads.create-ad" side="right" size="2xl" className={cn('gap-0 p-0', STEP_WINDOW)} data-testid="create-ad-dialog">
        <StepPanes
          header={(
            <SheetHeader className="gap-3 border-b border-border/50">
              <div className="space-y-0.5 pe-10 lg:pe-0">
                <SheetTitle>{t('title')}</SheetTitle>
                <SheetDescription>{pageName ? t('descriptionPage', { page: pageName }) : t('description')}</SheetDescription>
              </div>
              <ol className="flex items-center gap-1 sm:gap-2" aria-label={t('stepsLabel')}>
                {SECTIONS.map((key, i) => {
                  const current = key === step;
                  const done = i < 3 && i !== at && stepValid[i] && (i < at || ready);
                  return (
                    <li key={key} className="flex min-w-0 items-center gap-1 sm:gap-2">
                      {i > 0 && <span aria-hidden className="h-px w-3 shrink-0 bg-border sm:w-6" />}
                      <button type="button" aria-current={current ? 'step' : undefined} onClick={() => go(key)}
                        // A step opens once every step before it is complete.
                        disabled={!current && !stepValid.slice(0, i).every(Boolean)}
                        className={cn('flex min-h-8 min-w-0 items-center gap-2 rounded-full py-1 ps-1 pe-1 text-[13px] outline-none transition-colors duration-150 focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-60 sm:pe-2.5 pointer-coarse:min-h-11',
                          current ? 'pe-2.5 font-semibold text-foreground' : 'text-muted-foreground enabled:hover:text-foreground')}>
                        <span className={cn('flex size-6 shrink-0 items-center justify-center rounded-full text-xs font-semibold tabular-nums',
                          current ? 'bg-primary text-primary-foreground' : done ? 'bg-primary/15 text-primary' : 'bg-muted')}>
                          {done ? <Check className="size-3.5" aria-label={t('sectionDone')} /> : i + 1}
                        </span>
                        <span className={cn('truncate', !current && 'max-sm:sr-only')}>{t(`steps.${key}`)}</span>
                      </button>
                    </li>
                  );
                })}
              </ol>
            </SheetHeader>
          )}
          footer={(
            <SheetFooter className="flex-row flex-wrap items-center justify-end border-t border-border/50">
              <span className="me-auto text-xs text-muted-foreground" aria-live="polite">{missing ? t(`missing.${missing}`) : ''}</span>
              {at > 0 && <Button type="button" variant="ghost" onClick={() => go(SECTIONS[at - 1])} disabled={busy}>{t('back')}</Button>}
              {step !== 'review' ? (
                <Button type="button" onClick={() => go(SECTIONS[at + 1])} disabled={!stepValid[at] || filling}>{t('next')}</Button>
              ) : (
                // They stand where Next was: the second click of a double click on Next must not make or publish the ad.
                <>
                  <Button type="button" variant="outline" onClick={(e) => { if (e.detail < 2) void submit(false); }} disabled={busy || !ready}>
                    {busy && <Loader2 className="size-3.5 animate-spin" />} {t('createPaused')}
                  </Button>
                  <Button type="button" onClick={(e) => { if (e.detail < 2) void submit(true); }} disabled={busy || !ready}>
                    {busy && <Loader2 className="size-3.5 animate-spin" />} {t('publish')}
                  </Button>
                </>
              )}
            </SheetFooter>
          )}
          bodyRef={bodyRef} label={t(`steps.${step}`)} supportArea="ads.create-ad.preview" testId="create-ad-live-preview"
          previewOnPhone={step === 'ad' || step === 'review'}
          preview={(
            <AdPreview pageName={(pageId && pages.find((p) => p.id === pageId)?.name) || pageName} primaryText={primaryText} headline={format === 'carousel' ? (cards[0]?.headline ?? '') : headline}
              description={kind === 'instagram_direct' ? '' : description} ctaLabel={previewCta} allowStatus={statusFits(kind, sales)} onlyStatus={placeMode === 'status'}
              imageUrl={(format === 'carousel' ? cards[0]?.image?.preview : image?.preview) ?? null} />
          )}>
          {step === 'goal' ? goalStep : step === 'audience' ? audienceStep : step === 'ad' ? adStep : reviewStep}
        </StepPanes>
      </SheetContent>
      <LeadFormDialog open={leadFormOpen} onOpenChange={setLeadFormOpen} target={multi && pageId ? { adAccountId: account, pageId } : undefined} pageName={(pageId && pages.find((p) => p.id === pageId)?.name) || pageName} onCreated={(form) => {
        setForms([...(forms ?? []), { id: form.id, name: form.name, ...(multi ? { pageId } : {}) }]);
        setLeadFormId(form.id);
      }} />
    </Sheet>
  );
}

const AI_PILL = 'inline-flex min-h-8 items-center justify-center gap-1.5 rounded-full px-3 py-1 text-start text-[13px] font-medium outline-none focus-visible:ring-3 focus-visible:ring-ring/50 pointer-coarse:min-h-11';
const DROP = 'flex items-center justify-center overflow-hidden border border-dashed border-border bg-muted/40 text-muted-foreground outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50';
const chip = (on: boolean, leaveOut = false) => cn('rounded-full border px-3 py-1.5 text-xs outline-none focus-visible:ring-3 focus-visible:ring-ring/50 pointer-coarse:min-h-11',
  !on ? 'border-border text-muted-foreground hover:bg-muted' : leaveOut ? 'border-destructive/40 bg-destructive/10 text-destructive' : 'border-primary bg-primary/10 text-primary');

/** Optional fields behind one row, open from the start when something in it is already filled in. */
/** One ad type: its icon, name and what it does. A native radio underneath, so the arrow keys move between them. */
function GoalCard({ value, icon: Icon, checked, title, body, onChoose }: { value: string; icon: typeof Film; checked: boolean; title: string; body: string; onChoose: () => void }) {
  return (
    <label className={cn('flex cursor-pointer items-center gap-3 rounded-xl border bg-grouped-surface p-3 text-sm [@media(max-height:680px)_and_(pointer:fine)]:py-1.5 transition-colors duration-150 has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-primary',
      checked ? 'border-primary bg-primary/[0.05] ring-1 ring-primary' : 'border-border/70 hover:bg-muted/40')}>
      <input type="radio" name="ad-goal" value={value} checked={checked} onChange={onChoose} className="sr-only" />
      <span aria-hidden className={cn('flex size-9 shrink-0 items-center justify-center rounded-lg transition-colors duration-150', checked ? 'bg-primary text-primary-foreground' : 'bg-primary/10 text-primary')}>
        <Icon className="size-[18px]" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block font-medium text-foreground">{title}</span>
        {/* One column (a phone): only the chosen type explains itself, so the list stays short. */}
        <span className={cn('mt-0.5 block text-xs text-foreground/70', !checked && '@max-sm:hidden')}>{body}</span>
      </span>
    </label>
  );
}

function Disclosure({ title, hint, startOpen, testId, children }: { title: string; hint: string; startOpen: boolean; testId?: string; children: ReactNode }) {
  const [open, setOpen] = useState(startOpen);
  return (
    <details className="group rounded-xl border border-border" open={open} onToggle={(e) => setOpen(e.currentTarget.open)} data-testid={testId}>
      <summary className="flex cursor-pointer list-none items-center gap-3 rounded-xl px-4 py-3 text-sm font-medium text-foreground outline-none hover:bg-muted/50 focus-visible:ring-3 focus-visible:ring-ring/50 [&::-webkit-details-marker]:hidden">
        <span className="shrink-0">{title}</span>
        <span className="ms-auto min-w-0 truncate text-xs font-normal text-muted-foreground">{hint}</span>
        <ChevronDown className="size-4 shrink-0 text-muted-foreground transition-transform duration-150 group-open:rotate-180" aria-hidden />
      </summary>
      <div className="grid gap-4 border-t border-border p-4">{children}</div>
    </details>
  );
}

/** One file to add: a square that opens the file picker and shows what was chosen, with its rules beside it. */
function MediaPick({ title, help, action, label, icon: Icon, src, alt = '', busy, disabled, onPick, children }: {
  title: string; help: string;
  /** The words in the empty square. */
  action: string;
  label?: string; icon: typeof Film; src?: string; alt?: string; busy: boolean; disabled: boolean; onPick: () => void; children?: ReactNode;
}) {
  return (
    <div className="flex items-center gap-4">
      <button type="button" onClick={onPick} disabled={disabled} aria-label={label} className={cn(DROP, 'size-28 shrink-0 rounded-xl')}>
        {busy ? <Loader2 className="size-6 animate-spin" />
          // A local preview of the chosen file (blob: URL).
          // eslint-disable-next-line @next/next/no-img-element
          : src ? <img src={safePictureUrl(src)} alt={alt} className="size-full object-cover" />
          : <span className="flex w-full flex-col items-center gap-1 px-2 text-center text-xs"><Icon className="size-6" /><span className="line-clamp-2 wrap-anywhere">{action}</span></span>}
      </button>
      <div className="min-w-0 flex-1 space-y-2">
        <div>
          <p className="text-sm font-medium text-foreground">{title}</p>
          <p className="text-xs text-muted-foreground">{help}</p>
        </div>
        {children}
      </div>
    </div>
  );
}
