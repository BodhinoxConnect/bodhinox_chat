// Ad creation (ads module, part E): click-to-WhatsApp, click-to-Instagram-Direct,
// instant-form lead and website traffic ads, created from Bodhinox.
//
// Request: requestAdCreate runs after the route's session, CSRF and admin
// checks. In one worker transaction it re-checks the connection, the ad
// account, the permissions and the workspace's daily budget cap, records the
// draft and queues its meta.ad_create job, so nothing is acknowledged before it
// is durable.
//
// Create: the job makes the campaign, ad set, creative and ad in that order,
// each through its own outbound intent (adcreate:<draft>:<step>), storing each
// Meta id before the next step, so a retry continues where it stopped and never
// makes a step twice. Everything is created ACTIVE when the admin chose to
// publish (Meta then reviews the ad) and PAUSED otherwise. After an ambiguous
// outcome the step's object is looked up by name: one match is adopted; none or
// several leave the draft 'unknown' until an admin re-checks or discards it.
// A rejected step settles the draft 'failed' with Meta's code[:subcode] only.
// Tokens never leave the worker; Meta's error text is never kept.
import { Prisma } from '@prisma/client';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { hasMinRole } from '@/lib/auth/roles';
import { isCurrencyCode, minorToDecimalString } from '@/lib/commerce/money';
import { dispatchOnce, UncertainDispatchError } from '@/lib/jobs/dispatch';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { adSalesGoalEnabled, adTotalBudgetEnabled, metaAdsConfig, metaAdsManageEnabled, metaAdsMultiLoginEnabled, missingScopes } from './config';
import { adAccountCurrencyTx, spendLimitTx, type LoginLimit } from './accounts';
import { holdsAdAccountSql, loadActiveConnectionTx, markLoginInvalidTx, MetaAdsError, type ActiveConnectionSecrets, type MetaAdsActor, type MetaAdsErrorCode } from './connection';
import { exceedsCap, windowRange } from './run-times';
import { moneyMatchesMeta } from './currency';
import {
  AD_FORMATS, createAd, createAdSet, createCampaign, createCreative, findCreatedByName, getPageInstagramAccount, getReachEstimate, getVideoStatus,
  createLeadForm, isMetaThrottle, isMetaTokenInvalid, LEAD_FORM_BUTTONS, LEAD_QUESTION_TYPES, listAdPixels, listLeadForms, listPages, metaErrorCode, PLACEMENTS, SALES_EVENTS, uploadAdImage, uploadAdVideo, type AdFormat, type AdKind,
  searchTargeting, type CarouselCard, type Placement, type TargetInterest, type TargetingOption, type TargetingSearchType,
  type TargetPlace, type LeadFormInput, type LeadQuestionType, type ReachEstimate, type RunTimes, type AdPixel, type SalesEvent, type SalesGoal,
} from './graph';

export const AD_CREATE_JOB = 'meta.ad_create';
/** Sends, then reads only: a throttle or a crash is retried, a step is never made twice. */
export const AD_CREATE_MAX_ATTEMPTS = 5;
export const AD_KINDS: readonly AdKind[] = ['whatsapp', 'instagram_direct', 'lead_form', 'website', 'messenger'];
/** Kinds that must run from the connected Page (its Instagram account, or its lead forms). */
const CONNECTED_PAGE_KINDS: readonly AdKind[] = ['instagram_direct', 'lead_form'];
export type DraftStatus = 'queued' | 'created' | 'failed' | 'unknown' | 'discarded';
export type DraftStep = 'campaign' | 'adset' | 'creative' | 'ad' | 'done';
const STEPS: Exclude<DraftStep, 'done'>[] = ['campaign', 'adset', 'creative', 'ad'];

/** Call-to-action buttons each kind may use (the first is the default). */
export const CTA_TYPES: Record<AdKind, readonly string[]> = {
  whatsapp: ['WHATSAPP_MESSAGE'],
  instagram_direct: ['INSTAGRAM_MESSAGE'],
  messenger: ['MESSAGE_PAGE'],
  lead_form: ['SIGN_UP', 'LEARN_MORE', 'APPLY_NOW', 'GET_QUOTE', 'SUBSCRIBE', 'DOWNLOAD'],
  website: ['LEARN_MORE', 'SHOP_NOW', 'SIGN_UP', 'BOOK_TRAVEL', 'CONTACT_US', 'ORDER_NOW', 'GET_OFFER', 'APPLY_NOW', 'SUBSCRIBE', 'DOWNLOAD'],
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const META_ID = /^\d{1,32}$/;
const COUNTRY = /^[A-Z]{2}$/;
const HASH = /^[0-9a-f]{16,64}$/;
const E164 = /^\+[1-9]\d{6,14}$/;
const DAY_MS = 86_400_000;
/** The queue's own delay, not held against the one-day rule: an ad for exactly one day is still made. */
const LATE_MS = 3_600_000;
/** Largest budget accepted, in minor units (inside the column CHECK). */
export const MAX_DAILY_BUDGET_MINOR = 999_999_999_999_999;
/** Image bytes accepted for upload (Meta's own limit is larger; this keeps requests small). */
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

export interface AdCreateInput {
  adAccountId: string;
  kind: AdKind;
  name: string;
  /** Exactly one of the two budgets is set; a total one has an end time. */
  dailyBudgetMinor: number | null;
  lifetimeBudgetMinor: number | null;
  /** Days and hours the ad runs, only with a total budget; null = all the time. */
  runTimes: RunTimes | null;
  startTime: string;
  endTime: string | null;
  countries: string[];
  ageMin: number;
  ageMax: number;
  genders: number[];
  primaryText: string;
  headline: string | null;
  description: string | null;
  linkUrl: string | null;
  leadFormId: string | null;
  ctaType: string;
  imageHash: string;
  imageUrl: string | null;
  whatsappNumber: string | null;
  welcomeMessage: string | null;
  publish: boolean;
  /** Bodhinox audience ids (meta_audiences) the ad reaches / leaves out; resolved to Meta ids on request. */
  audienceIds: string[];
  excludedAudienceIds: string[];
  format: AdFormat;
  videoId: string | null;
  cards: CarouselCard[] | null;
  /** Empty: Meta's automatic placements. */
  placements: Placement[];
  interests: TargetInterest[];
  places: TargetPlace[];
  locales: number[];
  /** A cost cap per result in minor units; null = Meta's lowest cost. */
  bidCapMinor: number | null;
  /** Another of the admin's Facebook Pages to run the ad from; null = the connected Page. */
  pageId: string | null;
  /** A website ad aimed at sales (AD_SALES_GOAL_ENABLED); null = visits. */
  sales: SalesGoal | null;
}

/** Video files accepted for upload (one request to Meta; the proxy body limit in next.config.ts is 32 MB). */
export const MAX_VIDEO_BYTES = 30 * 1024 * 1024;
/** WhatsApp Status runs click-to-WhatsApp and website ads only (Meta). */
const STATUS_KINDS: readonly AdKind[] = ['whatsapp', 'website'];
/** Carousels for the kinds whose card links Meta documents (Instagram Direct uses one image or a video). */
const CAROUSEL_KINDS: readonly AdKind[] = ['whatsapp', 'lead_form', 'website'];

const nameOf = (value: unknown): string | null => (typeof value === 'string' && value.trim() && value.trim().length <= 200 ? value.trim() : null);

/** Interests, places and languages chosen from Meta's targeting search; null when malformed. */
function targetingLists(b: Record<string, unknown>): Pick<AdCreateInput, 'interests' | 'places' | 'locales' | 'placements'> | null {
  const list = (value: unknown, max: number) => (value === undefined || value === null ? [] : Array.isArray(value) && value.length <= max ? value : null);
  const rawInterests = list(b.interests, 25), rawPlaces = list(b.places, 25), rawLocales = list(b.locales, 10), rawPlacements = list(b.placements, 5);
  if (!rawInterests || !rawPlaces || !rawLocales || !rawPlacements) return null;
  const interests: TargetInterest[] = [];
  for (const i of rawInterests) {
    const r = i as Record<string, unknown> | null;
    const name = nameOf(r?.name);
    if (!r || typeof r.id !== 'string' || !META_ID.test(r.id) || !name) return null;
    if (!interests.some((x) => x.id === r.id)) interests.push({ id: r.id, name });
  }
  const places: TargetPlace[] = [];
  for (const p of rawPlaces) {
    const r = p as Record<string, unknown> | null;
    const name = nameOf(r?.name);
    const countryCode = r?.countryCode === null || r?.countryCode === undefined ? null : typeof r.countryCode === 'string' && COUNTRY.test(r.countryCode) ? r.countryCode : undefined;
    if (!r || (r.type !== 'region' && r.type !== 'city') || typeof r.key !== 'string' || !META_ID.test(r.key) || !name || countryCode === undefined) return null;
    if (!places.some((x) => x.type === r.type && x.key === r.key)) places.push({ type: r.type, key: r.key, name, countryCode });
  }
  if (!rawLocales.every((l) => typeof l === 'number' && Number.isInteger(l) && l > 0 && l < 100_000)) return null;
  if (!rawPlacements.every((p) => typeof p === 'string' && (PLACEMENTS as readonly string[]).includes(p))) return null;
  return { interests, places, locales: [...new Set(rawLocales as number[])], placements: [...new Set(rawPlacements as Placement[])] };
}

const text = (value: unknown, max: number, min = 0): string | null => {
  if (value === undefined || value === null) return min ? null : '';
  if (typeof value !== 'string') return null;
  const v = value.trim();
  return v.length >= min && v.length <= max ? v : null;
};
const optional = (value: unknown, max: number): string | null | undefined => {
  if (value === undefined || value === null || value === '') return null;
  const v = text(value, max, 1);
  return v === null ? undefined : v;
};
const httpsLink = (value: unknown): string | null => {
  if (typeof value !== 'string' || value.length > 2048) return null;
  try {
    const url = new URL(value.trim());
    return url.protocol === 'https:' && !!url.hostname ? url.toString() : null;
  } catch {
    return null;
  }
};

/** Up to 10 distinct audience ids; null when malformed. */
const uuidList = (value: unknown): string[] | null => {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 10 || !value.every((v) => typeof v === 'string' && UUID.test(v))) return null;
  return [...new Set(value.map((v: string) => v.toLowerCase()))];
};

/** Countries, ages and genders; null when malformed. */
function peopleOf(b: Record<string, unknown>): Pick<AdCreateInput, 'countries' | 'ageMin' | 'ageMax' | 'genders'> | null {
  const countries = Array.isArray(b.countries) ? [...new Set(b.countries.map((c) => (typeof c === 'string' ? c.trim().toUpperCase() : '')))] : [];
  if (!countries.length || countries.length > 25 || !countries.every((c) => COUNTRY.test(c))) return null;
  const ageMin = b.ageMin === undefined ? 18 : b.ageMin;
  const ageMax = b.ageMax === undefined ? 65 : b.ageMax;
  if (typeof ageMin !== 'number' || typeof ageMax !== 'number' || !Number.isInteger(ageMin) || !Number.isInteger(ageMax)
    || ageMin < 18 || ageMax > 65 || ageMin > ageMax) return null;
  const genders = Array.isArray(b.genders) ? [...new Set(b.genders)] : [];
  if (!genders.every((g) => g === 1 || g === 2)) return null;
  return { countries, ageMin, ageMax, genders: genders as number[] };
}

/** The Bodhinox audiences to include and leave out; null when malformed or when one is in both. */
function audienceLists(b: Record<string, unknown>): Pick<AdCreateInput, 'audienceIds' | 'excludedAudienceIds'> | null {
  const audienceIds = uuidList(b.audienceIds);
  const excludedAudienceIds = uuidList(b.excludedAudienceIds);
  if (!audienceIds || !excludedAudienceIds || audienceIds.some((a) => excludedAudienceIds.includes(a))) return null;
  return { audienceIds, excludedAudienceIds };
}

/** Days (0 = Sunday) and whole hours; null = all the time, undefined when malformed. */
function runTimesOf(value: unknown): RunTimes | null | undefined {
  if (value === undefined || value === null) return null;
  const r = value as Record<string, unknown>;
  const hour = (h: unknown): h is number => typeof h === 'number' && Number.isInteger(h) && h >= 0 && h <= 24;
  if (!Array.isArray(r.days) || !r.days.length || !r.days.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)) return undefined;
  if (!hour(r.fromHour) || !hour(r.toHour) || r.fromHour >= r.toHour) return undefined;
  const days = [...new Set(r.days as number[])].sort();
  return days.length === 7 && r.toHour - r.fromHour === 24 ? null : { days, fromHour: r.fromHour, toHour: r.toHour };
}

/** The pixel and event of a website ad aimed at sales; null = visits, undefined when malformed or on another kind. */
function salesOf(value: unknown, kind: AdKind): SalesGoal | null | undefined {
  if (value === undefined || value === null) return null;
  const s = value as Record<string, unknown>;
  const event = SALES_EVENTS.find((e) => e === s.event);
  return kind === 'website' && typeof s.pixelId === 'string' && META_ID.test(s.pixelId) && event ? { pixelId: s.pixelId, event } : undefined;
}

export type AdReachInput = Pick<AdCreateInput, 'adAccountId' | 'countries' | 'ageMin' | 'ageMax' | 'genders' | 'audienceIds'
  | 'excludedAudienceIds' | 'interests' | 'places' | 'locales' | 'placements'>;

/** A validated audience size request (the audience half of a create request), or null (400). */
export function parseAdReachInput(body: unknown): AdReachInput | null {
  if (!body || typeof body !== 'object') return null;
  const b = body as Record<string, unknown>;
  if (typeof b.adAccountId !== 'string' || !META_ID.test(b.adAccountId)) return null;
  const people = peopleOf(b), audiences = audienceLists(b), targeting = targetingLists(b);
  return people && audiences && targeting ? { adAccountId: b.adAccountId, ...people, ...audiences, ...targeting } : null;
}

/** A validated create request, or null (400). Times are ISO strings; a start in the past starts now. */
export function parseAdCreateInput(body: unknown, now: number = Date.now()): AdCreateInput | null {
  if (!body || typeof body !== 'object') return null;
  let b = body as Record<string, unknown>;
  const kind = b.kind as AdKind;
  if (!AD_KINDS.includes(kind)) return null;
  if (typeof b.adAccountId !== 'string' || !META_ID.test(b.adAccountId)) return null;
  const adAccountId = b.adAccountId;
  const name = text(b.name, 200, 1);
  const primaryText = text(b.primaryText, 2000, 1);
  const headline = optional(b.headline, 255);
  const description = optional(b.description, 255);
  if (!name || !primaryText || headline === undefined || description === undefined) return null;
  const total = b.lifetimeBudgetMinor !== undefined && b.lifetimeBudgetMinor !== null;
  if (total && b.dailyBudgetMinor !== undefined && b.dailyBudgetMinor !== null) return null;
  const budget = total ? b.lifetimeBudgetMinor : b.dailyBudgetMinor;
  if (typeof budget !== 'number' || !Number.isSafeInteger(budget) || budget <= 0 || budget > MAX_DAILY_BUDGET_MINOR) return null;

  const startMs = typeof b.startTime === 'string' ? Date.parse(b.startTime) : now;
  if (!Number.isFinite(startMs) || startMs > now + 365 * DAY_MS) return null;
  const start = Math.max(startMs, now);
  let end: number | null = null;
  if (b.endTime !== undefined && b.endTime !== null && b.endTime !== '') {
    end = typeof b.endTime === 'string' ? Date.parse(b.endTime) : NaN;
    // A daily budget needs a run longer than a day; a total one is held to the same.
    if (!Number.isFinite(end) || end < start + DAY_MS || end > now + 2 * 365 * DAY_MS) return null;
  }
  const runTimes = runTimesOf(b.runTimes);
  if (runTimes === undefined || (total ? end === null : runTimes !== null)) return null;

  const people = peopleOf(b);
  if (!people) return null;

  const cta = typeof b.ctaType === 'string' && b.ctaType ? b.ctaType : CTA_TYPES[kind][0];
  if (!CTA_TYPES[kind].includes(cta)) return null;
  if (b.format === 'carousel' && Array.isArray(b.cards) && b.imageHash === undefined) b = { ...b, imageHash: (b.cards[0] as { imageHash?: unknown } | undefined)?.imageHash };
  if (typeof b.imageHash !== 'string' || !HASH.test(b.imageHash)) return null;
  const imageUrl = b.imageUrl === undefined || b.imageUrl === null || b.imageUrl === '' ? null : httpsLink(b.imageUrl);
  if (b.imageUrl && !imageUrl) return null;

  const linkUrl = kind === 'website' ? httpsLink(b.linkUrl) : null;
  if (kind === 'website' && !linkUrl) return null;
  const leadFormId = kind === 'lead_form' && typeof b.leadFormId === 'string' && META_ID.test(b.leadFormId) ? b.leadFormId : null;
  if (kind === 'lead_form' && !leadFormId) return null;
  let whatsappNumber: string | null = null;
  if (kind === 'whatsapp' && b.whatsappNumber) {
    const digits = typeof b.whatsappNumber === 'string' ? b.whatsappNumber.replace(/[\s()-]/g, '') : '';
    whatsappNumber = digits.startsWith('+') ? digits : `+${digits}`;
    if (!E164.test(whatsappNumber)) return null;
  }
  const welcome = kind === 'whatsapp' ? optional(b.welcomeMessage, 300) : null;
  if (welcome === undefined) return null;
  const targeting = targetingLists(b);
  if (!targeting) return null;
  if (targeting.placements.includes('whatsapp_status') && !STATUS_KINDS.includes(kind)) return null;
  const format = (b.format === undefined ? 'image' : b.format) as AdFormat;
  if (!AD_FORMATS.includes(format)) return null;
  const videoId = format === 'video' && typeof b.videoId === 'string' && META_ID.test(b.videoId) ? b.videoId : null;
  if (format === 'video' && !videoId) return null;
  let cards: CarouselCard[] | null = null;
  if (format === 'carousel') {
    if (!CAROUSEL_KINDS.includes(kind) || !Array.isArray(b.cards) || b.cards.length < 2 || b.cards.length > 10) return null;
    cards = [];
    for (const c of b.cards) {
      const r = c as Record<string, unknown> | null;
      const cardHeadline = r ? optional(r.headline, 255) : undefined;
      const cardDescription = r ? optional(r.description, 255) : undefined;
      if (!r || typeof r.imageHash !== 'string' || !HASH.test(r.imageHash) || cardHeadline === undefined || cardDescription === undefined) return null;
      // Website cards may each open their own page; other kinds share the ad's destination.
      const cardLink = kind === 'website' && r.link ? httpsLink(r.link) : null;
      if (kind === 'website' && r.link && !cardLink) return null;
      cards.push({ imageHash: r.imageHash, headline: cardHeadline, description: cardDescription, link: cardLink });
    }
  }
  let bidCapMinor: number | null = null;
  if (b.bidCapMinor !== undefined && b.bidCapMinor !== null) {
    if (typeof b.bidCapMinor !== 'number' || !Number.isSafeInteger(b.bidCapMinor) || b.bidCapMinor <= 0 || b.bidCapMinor > budget) return null;
    bidCapMinor = b.bidCapMinor;
  }
  let pageId: string | null = null;
  if (b.pageId !== undefined && b.pageId !== null && b.pageId !== '') {
    if (typeof b.pageId !== 'string' || !META_ID.test(b.pageId)) return null;
    pageId = b.pageId;
  }
  const audiences = audienceLists(b);
  if (!audiences) return null;
  const sales = salesOf(b.sales, kind);
  // Not offered until a live test has shown that Meta takes WhatsApp Status with a sales goal.
  if (sales === undefined || (sales && targeting.placements.includes('whatsapp_status'))) return null;

  return {
    adAccountId, kind, name, dailyBudgetMinor: total ? null : budget, lifetimeBudgetMinor: total ? budget : null, runTimes,
    startTime: new Date(start).toISOString(), endTime: end === null ? null : new Date(end).toISOString(),
    ...people, primaryText, headline, description, linkUrl, leadFormId,
    ctaType: cta, imageHash: b.imageHash, imageUrl, whatsappNumber, welcomeMessage: welcome, publish: b.publish === true,
    ...audiences, format, videoId, cards, ...targeting, bidCapMinor, pageId, sales,
  };
}

export interface AdDraftDto {
  id: string;
  adAccountId: string;
  kind: AdKind;
  name: string;
  /** One of the two is set. */
  dailyBudget: number | null;
  totalBudget: number | null;
  runTimes: RunTimes | null;
  currency: string | null;
  publish: boolean;
  status: DraftStatus;
  step: DraftStep;
  campaignId: string | null;
  adsetId: string | null;
  adId: string | null;
  lastErrorCode: string | null;
  imageUrl: string | null;
  createdAt: string;
  completedAt: string | null;
  /** The draft this one is an A/B variant of. */
  variantOf: string | null;
  /** The Meta ad this one replaces (paused once this one exists). */
  replacesAdId: string | null;
  pageId: string;
  /** Only on a website ad aimed at sales. */
  sales?: SalesGoal;
  /** Only an image ad can be edited or get an A/B variant. */
  format: AdFormat;
}

/** An earlier ad's choices, to start a new one from in Create ad (money as the form's text, in the ad account's currency). */
export interface AdDraftSetup {
  adAccountId: string; pageId: string; kind: AdKind; budget: string;
  /** Null for a daily budget. Apart from `budget`, so a total is never filled in as a daily one. */
  totalBudget: string | null; runTimes: RunTimes | null; bidCap: string; countries: string[]; ageMin: number; ageMax: number; genders: number[];
  primaryText: string; headline: string | null; description: string | null; linkUrl: string | null; cta: string;
  whatsappNumber: string | null; welcome: string | null; leadFormId: string | null;
  placements: Placement[]; interests: TargetInterest[]; places: TargetPlace[]; locales: number[];
  /** Bodhinox audience ids, only the ones still ready in the ad's ad account. */
  audienceIds: string[]; excludedAudienceIds: string[];
  /** How many of the ad's audiences are not in those lists any more. */
  audiencesGone: number;
  format: AdFormat; image: { hash: string; url: string } | null; videoId: string | null;
  /** A carousel's words; its pictures have no stored address to show, so they are added again. */
  cards: Omit<CarouselCard, 'imageHash'>[] | null;
  /** Only for a website ad aimed at sales; the pixel is checked again for the new ad. */
  sales?: SalesGoal;
}

interface DraftRow {
  id: string; ad_account_id: string; page_id: string; kind: AdKind; name: string; daily_budget_minor: bigint | null; currency: string | null;
  start_time: Date; end_time: Date | null; countries: string[]; age_min: number; age_max: number; genders: number[];
  primary_text: string; headline: string | null; description: string | null; link_url: string | null; lead_form_id: string | null;
  cta_type: string; image_hash: string; image_url: string | null; whatsapp_number: string | null; welcome_message: string | null;
  publish: boolean; status: DraftStatus | 'queued_total' | 'queued_sales'; step: DraftStep; campaign_id: string | null; adset_id: string | null;
  creative_id: string | null; ad_id: string | null; last_error_code: string | null; created_at: Date; completed_at: Date | null;
  audience_ids: string[]; excluded_audience_ids: string[];
  format: AdFormat; video_id: string | null; cards: CarouselCard[] | null; placements: Placement[]; interests: TargetInterest[];
  places: TargetPlace[]; locales: number[]; variant_of: string | null; bid_cap_minor: bigint | null; replaces_ad_id: string | null;
  lifetime_budget_minor: bigint | null; run_times: RunTimes | null; sales_pixel_id: string | null; sales_event: SalesEvent | null;
}

const minor = (value: bigint | null) => (value === null ? null : Number(value));

/**
 * What a draft that is being made is stored as. One with a total budget has its own word, and the database refuses it
 * 'queued' or with a daily budget (20270425120000): code from before total budgets only works on 'queued' ones, so
 * after a rollback it leaves this one alone instead of sending a daily budget. An ad aimed at sales has its own word for
 * the same reason, with either budget, and is stored as kind 'website_sales' (20270429110000): the database then also
 * refuses that older code's copy of it, which would be an ad aimed at visits.
 */
const queuedAs = (r: Pick<DraftRow, 'lifetime_budget_minor' | 'sales_pixel_id'>) =>
  (r.sales_pixel_id ? 'queued_sales' : r.lifetime_budget_minor === null ? 'queued' : 'queued_total');

const salesGoal = (r: Pick<DraftRow, 'sales_pixel_id' | 'sales_event'>): SalesGoal | null =>
  (r.sales_pixel_id && r.sales_event ? { pixelId: r.sales_pixel_id, event: r.sales_event } : null);
/** Only on an ad aimed at sales, so every other answer is as before. */
const salesPart = (r: DraftRow) => { const sales = salesGoal(r); return sales ? { sales } : {}; };

const draftDto = (r: DraftRow): AdDraftDto => ({
  id: r.id, adAccountId: r.ad_account_id, kind: r.kind, name: r.name, dailyBudget: minor(r.daily_budget_minor), totalBudget: minor(r.lifetime_budget_minor),
  runTimes: r.run_times, currency: r.currency, publish: r.publish, status: r.status === 'queued_total' || r.status === 'queued_sales' ? 'queued' : r.status, step: r.step, campaignId: r.campaign_id, adsetId: r.adset_id, adId: r.ad_id,
  lastErrorCode: r.last_error_code, imageUrl: r.image_url, createdAt: r.created_at.toISOString(),
  completedAt: r.completed_at?.toISOString() ?? null, variantOf: r.variant_of,
  replacesAdId: r.replaces_ad_id, pageId: r.page_id, format: r.format, ...salesPart(r),
});

const DRAFT_COLUMNS = `id::text AS id, ad_account_id, page_id, CASE WHEN kind='website_sales' THEN 'website' ELSE kind END AS kind, name, daily_budget_minor, currency, start_time, end_time,
  countries, age_min, age_max, genders, primary_text, headline, description, link_url, lead_form_id, cta_type, image_hash,
  image_url, whatsapp_number, welcome_message, publish, status, step, campaign_id, adset_id, creative_id, ad_id,
  last_error_code, created_at, completed_at, audience_ids, excluded_audience_ids, format, video_id, cards, placements, interests,
  places, locales, variant_of::text AS variant_of, bid_cap_minor, replaces_ad_id, lifetime_budget_minor, run_times,
  sales_pixel_id, sales_event`;

const raw = (sql: string) => Prisma.raw(sql);

const worker = <T>(accountId: string, work: (tx: TenantTransaction) => Promise<T>, userId?: string) =>
  withTenant({ accountId, userId, role: 'owner' }, work, getWorkerPrisma());

const audit = (tx: TenantTransaction, actor: MetaAdsActor, action: string, resourceId: string, metadata: Record<string, unknown>) =>
  tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
    VALUES(${actor.accountId}::uuid,${actor.userId}::uuid,${action},${resourceId},${JSON.stringify(metadata)}::jsonb)`;

/** Creating ads needs ads_management and pages_manage_ads on the grant. */
const CREATE_SCOPES = ['ads_management', 'pages_manage_ads'] as const;
export const missingCreateScopes = (scopes: readonly string[]) => [
  ...missingScopes(scopes, 'manage'),
  ...CREATE_SCOPES.filter((s) => s !== 'ads_management' && !scopes.includes(s)),
];

function requireCreator(actor: MetaAdsActor): void {
  if (!metaAdsConfig()) throw new MetaAdsError('meta_ads_not_enabled');
  if (!metaAdsManageEnabled()) throw new MetaAdsError('manage_not_enabled');
  if (!hasMinRole(actor.role, 'admin')) throw new MetaAdsError('forbidden');
}

/** Bodhinox audience ids to Meta ids: each must be ready in the same ad account, or the request is refused. */
async function resolveAudiencesTx(tx: TenantTransaction, accountId: string, adAccountId: string, include: string[],
  exclude: string[]): Promise<{ include: string[]; exclude: string[] }> {
  const wanted = [...include, ...exclude];
  if (!wanted.length) return { include: [], exclude: [] };
  const rows = await tx.$queryRaw<{ id: string; meta_audience_id: string }[]>`SELECT id::text AS id, meta_audience_id FROM meta_audiences
    WHERE account_id=${accountId}::uuid AND ad_account_id=${adAccountId} AND status='ready' AND meta_audience_id IS NOT NULL
      AND id = ANY(${wanted}::uuid[])`;
  const byId = new Map(rows.map((r) => [r.id, r.meta_audience_id]));
  if (wanted.some((w) => !byId.has(w))) throw new MetaAdsError('invalid_choice');
  return { include: include.map((i) => byId.get(i)!), exclude: exclude.map((i) => byId.get(i)!) };
}

/** The active login holding this linked ad account, with its token; refused when it is no ad account of this workspace. */
async function adAccountLoginTx(tx: TenantTransaction, accountId: string, adAccountId: string): Promise<ActiveConnectionSecrets & { userToken: string }> {
  const conn = await loadActiveConnectionTx(tx, accountId, { adAccountId });
  if (!conn) throw new MetaAdsError((await loadActiveConnectionTx(tx, accountId, 'first')) ? 'invalid_choice' : 'not_connected');
  if (!conn.userToken) throw new MetaAdsError('not_connected');
  return { ...conn, userToken: conn.userToken };
}

/** Whether the draft's budget and cost cap mean the same to Meta (currency.ts): the ad account's currency, else the one stored with it. */
const draftMoneyMatchesTx = async (tx: TenantTransaction, accountId: string, draft: Pick<DraftRow, 'ad_account_id' | 'currency'>) =>
  moneyMatchesMeta((await adAccountCurrencyTx(tx, accountId, draft.ad_account_id)) ?? draft.currency);

/**
 * Why a budget may not be spent on these dates, counted from `now` (or a later start), or null: a total one needs a day
 * left (less `grace`) and, with days and hours, one of them before the end; each budget has to fit the workspace cap.
 */
function budgetRefusal(capMinor: bigint | null, draft: Pick<DraftRow, 'daily_budget_minor' | 'lifetime_budget_minor' | 'run_times' | 'start_time' | 'end_time'>,
  now: number = Date.now(), grace = 0): MetaAdsErrorCode | null {
  const from = Math.max(now, draft.start_time.getTime());
  if (draft.lifetime_budget_minor !== null) {
    const end = draft.end_time!.getTime();
    if (end < from + DAY_MS - grace) return 'end_date_passed';
    if (draft.run_times && windowRange(draft.run_times, from, end).most === 0) return 'no_scheduled_time';
  }
  return exceedsCap(minor(capMinor), { daily: minor(draft.daily_budget_minor), lifetime: minor(draft.lifetime_budget_minor) }, draft, now) ? 'over_budget_cap' : null;
}

/** Records the draft and queues its creation (admin). */
export async function requestAdCreate(actor: MetaAdsActor, input: AdCreateInput): Promise<AdDraftDto> {
  requireCreator(actor);
  if (input.lifetimeBudgetMinor !== null && !adTotalBudgetEnabled()) throw new MetaAdsError('invalid_request');
  if (input.sales && !adSalesGoalEnabled()) throw new MetaAdsError('invalid_request');
  if (input.sales && !(await listPixelsForAd(actor, input.adAccountId)).some((p) => p.id === input.sales!.pixelId)) throw new MetaAdsError('pixel_not_available');
  const chosenPage = input.pageId ? await checkedPage(actor, input.adAccountId, input.pageId, input.kind) : null;
  return worker(actor.accountId, async (tx) => {
    const [conn] = await tx.$queryRaw<{ id: string; status: string; page_id: string | null; scopes: string[]; max_daily_budget_minor: bigint | null; budget_cap_needed: boolean }[]>`
      SELECT id::text AS id, status, page_id, scopes, max_daily_budget_minor, budget_cap_needed FROM meta_ad_connections
      WHERE account_id=${actor.accountId}::uuid AND status<>'disconnected'
      ORDER BY ${holdsAdAccountSql(actor.accountId, input.adAccountId)} DESC, created_at LIMIT 1 FOR UPDATE`;
    if (!conn) throw new MetaAdsError('not_connected');
    if (conn.status === 'token_invalid') throw new MetaAdsError('token_invalid');
    if (conn.status !== 'active' || !conn.page_id) throw new MetaAdsError('not_connected');
    if (missingCreateScopes(conn.scopes).length) throw new MetaAdsError('missing_scope');
    const limit = await spendLimitTx(tx, actor.accountId, input.adAccountId, conn);
    if (limit.needed) throw new MetaAdsError('limit_needed');
    // The login's first Page needs no choice; any other chosen one is used as chosen.
    const pageId = chosenPage === conn.page_id ? null : chosenPage;
    const [account] = await tx.$queryRaw<{ currency: string | null }[]>`SELECT currency FROM meta_ad_accounts
      WHERE account_id=${actor.accountId}::uuid AND connection_id=${conn.id}::uuid AND ad_account_id=${input.adAccountId}`;
    if (!account) throw new MetaAdsError('invalid_choice');
    if (!moneyMatchesMeta(account.currency)) throw new MetaAdsError('currency_not_supported');
    // A form works only on its own Page: refused here, before a campaign exists at Meta.
    if (input.leadFormId && (pageId || metaAdsMultiLoginEnabled())) {
      const [form] = await tx.$queryRaw<{ page_id: string | null }[]>`SELECT page_id FROM meta_lead_forms
        WHERE account_id=${actor.accountId}::uuid AND form_id=${input.leadFormId}`;
      if (form?.page_id && form.page_id !== (pageId ?? conn.page_id)) throw new MetaAdsError('invalid_choice');
    }
    const start = new Date(input.startTime);
    const refusal = budgetRefusal(limit.cap, {
      daily_budget_minor: input.dailyBudgetMinor === null ? null : BigInt(input.dailyBudgetMinor),
      lifetime_budget_minor: input.lifetimeBudgetMinor === null ? null : BigInt(input.lifetimeBudgetMinor),
      run_times: input.runTimes, start_time: start, end_time: input.endTime ? new Date(input.endTime) : null,
    }, start.getTime());
    if (refusal) throw new MetaAdsError(refusal);
    const audiences = await resolveAudiencesTx(tx, actor.accountId, input.adAccountId, input.audienceIds, input.excludedAudienceIds);
    const [row] = await tx.$queryRaw<DraftRow[]>`
      INSERT INTO meta_ad_drafts(account_id, connection_id, ad_account_id, page_id, kind, name, daily_budget_minor, currency,
        start_time, end_time, countries, age_min, age_max, genders, primary_text, headline, description, link_url, lead_form_id,
        cta_type, image_hash, image_url, whatsapp_number, welcome_message, publish, requested_by, audience_ids, excluded_audience_ids,
        format, video_id, cards, placements, interests, places, locales, bid_cap_minor,
        lifetime_budget_minor, run_times, sales_pixel_id, sales_event, status)
      VALUES(${actor.accountId}::uuid, ${conn.id}::uuid, ${input.adAccountId}, ${pageId ?? conn.page_id}, ${input.sales ? 'website_sales' : input.kind}, ${input.name},
        ${input.dailyBudgetMinor}::bigint, ${account.currency}, ${input.startTime}::timestamptz, ${input.endTime}::timestamptz,
        ${input.countries}::text[], ${input.ageMin}, ${input.ageMax}, ${input.genders}::int[], ${input.primaryText},
        ${input.headline}, ${input.description}, ${input.linkUrl}, ${input.leadFormId}, ${input.ctaType}, ${input.imageHash},
        ${input.imageUrl}, ${input.whatsappNumber}, ${input.welcomeMessage}, ${input.publish}, ${actor.userId}::uuid,
        ${audiences.include}::text[], ${audiences.exclude}::text[], ${input.format}, ${input.videoId},
        ${input.cards ? JSON.stringify(input.cards) : null}::jsonb, ${input.placements}::text[], ${JSON.stringify(input.interests)}::jsonb,
        ${JSON.stringify(input.places)}::jsonb, ${input.locales}::int[], ${input.bidCapMinor}::bigint,
        ${input.lifetimeBudgetMinor}::bigint, ${input.runTimes ? JSON.stringify(input.runTimes) : null}::jsonb,
        ${input.sales?.pixelId ?? null}, ${input.sales?.event ?? null},
        ${input.sales ? 'queued_sales' : input.lifetimeBudgetMinor === null ? 'queued' : 'queued_total'})
      RETURNING ${raw(DRAFT_COLUMNS)}`;
    await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,max_attempts)
      VALUES(${AD_CREATE_JOB},${actor.accountId}::uuid,${JSON.stringify({ draftId: row.id })}::jsonb,${`adcreate:${row.id}`},
        ${AD_CREATE_MAX_ATTEMPTS})`;
    await audit(tx, actor, 'meta_ads.ad_create_request', row.id, {
      adAccountId: input.adAccountId, kind: input.kind, publish: input.publish,
      ...(input.lifetimeBudgetMinor === null ? { dailyBudgetMinor: input.dailyBudgetMinor }
        : { lifetimeBudgetMinor: input.lifetimeBudgetMinor, endTime: input.endTime, runTimes: input.runTimes }),
      ...(pageId ? { pageId } : {}), ...(input.bidCapMinor ? { bidCapMinor: input.bidCapMinor } : {}), ...(input.sales ? { sales: input.sales } : {}),
    });
    return draftDto(row);
  }, actor.userId);
}


/** The latest drafts (any member; app-role read). */
export async function listAdDrafts(actor: MetaAdsActor): Promise<AdDraftDto[]> {
  return withTenant({ accountId: actor.accountId, userId: actor.userId, role: actor.role }, async (tx) => {
    const rows = await tx.$queryRaw<DraftRow[]>`SELECT ${raw(DRAFT_COLUMNS)} FROM meta_ad_drafts
      WHERE account_id=${actor.accountId}::uuid ORDER BY created_at DESC LIMIT 20`;
    return rows.map(draftDto);
  });
}

/** One earlier ad's choices for "Start from" in Create ad (admin, a read). The new ad is checked and made from scratch. */
export async function getAdDraftSetup(actor: MetaAdsActor, id: string): Promise<AdDraftSetup> {
  requireCreator(actor);
  if (!UUID.test(id)) throw new MetaAdsError('invalid_request');
  const { r, audiences } = await withTenant({ accountId: actor.accountId, userId: actor.userId, role: actor.role }, async (tx) => {
    const [draft] = await tx.$queryRaw<DraftRow[]>`
      SELECT ${raw(DRAFT_COLUMNS)} FROM meta_ad_drafts WHERE account_id=${actor.accountId}::uuid AND id=${id}::uuid`;
    if (!draft) throw new MetaAdsError('not_found');
    // An edit or A/B variant that was not made belongs in an ad set that already runs: as a new ad it would get a second budget.
    if ((draft.variant_of || draft.replaces_ad_id) && draft.status !== 'created') throw new MetaAdsError('invalid_choice');
    // A draft keeps Meta's audience ids; the form chooses among Bodhinox audiences.
    const wanted = [...draft.audience_ids, ...draft.excluded_audience_ids];
    const rows = wanted.length ? await tx.$queryRaw<{ id: string; meta_audience_id: string }[]>`SELECT id::text AS id, meta_audience_id FROM meta_audiences
      WHERE account_id=${actor.accountId}::uuid AND ad_account_id=${draft.ad_account_id} AND status='ready'
        AND meta_audience_id = ANY(${wanted}::text[])` : [];
    return { r: draft, audiences: new Map(rows.map((a) => [a.meta_audience_id, a.id])) };
  });
  const known = (metaIds: string[]) => metaIds.flatMap((metaId) => audiences.get(metaId) ?? []);
  const audienceIds = known(r.audience_ids), excludedAudienceIds = known(r.excluded_audience_ids);
  // An unknown currency has no known number of decimals: the budget is left for the admin to type.
  const amount = (minor: bigint | null) => (minor !== null && r.currency && isCurrencyCode(r.currency) ? minorToDecimalString(minor, r.currency) : '');
  return {
    adAccountId: r.ad_account_id, pageId: r.page_id, kind: r.kind, budget: amount(r.daily_budget_minor),
    totalBudget: r.lifetime_budget_minor === null ? null : amount(r.lifetime_budget_minor), runTimes: r.run_times, bidCap: amount(r.bid_cap_minor),
    countries: r.countries, ageMin: r.age_min, ageMax: r.age_max, genders: r.genders,
    primaryText: r.primary_text, headline: r.headline, description: r.description, linkUrl: r.link_url, cta: r.cta_type,
    whatsappNumber: r.whatsapp_number, welcome: r.welcome_message, leadFormId: r.lead_form_id,
    placements: r.placements, interests: r.interests, places: r.places, locales: r.locales,
    audienceIds, excludedAudienceIds,
    audiencesGone: r.audience_ids.length + r.excluded_audience_ids.length - audienceIds.length - excludedAudienceIds.length,
    format: r.format, image: r.image_url ? { hash: r.image_hash, url: r.image_url } : null, videoId: r.video_id,
    cards: r.cards?.map(({ headline, description, link }) => ({ headline, description, link })) ?? null,
    ...salesPart(r),
  };
}

// ---------------------------------------------------------------------------
// The job

const stepName = (draft: DraftRow, step: Exclude<DraftStep, 'done'>) =>
  step === 'adset' ? `${draft.name} · ad set` : step === 'creative' ? `${draft.name} · creative ${draft.id.slice(0, 8)}` : draft.name;

const lookup = (draft: DraftRow, step: Exclude<DraftStep, 'done'>) => {
  switch (step) {
    case 'campaign': return { edge: 'campaigns' as const, parent: draft.ad_account_id };
    case 'adset': return draft.campaign_id ? { edge: 'adsets' as const, parent: draft.campaign_id } : null;
    case 'creative': return { edge: 'adcreatives' as const, parent: draft.ad_account_id };
    case 'ad': return draft.adset_id ? { edge: 'ads' as const, parent: draft.adset_id } : null;
  }
};

const ID_COLUMN = { campaign: 'campaign_id', adset: 'adset_id', creative: 'creative_id', ad: 'ad_id' } as const;
const nextStep = (step: Exclude<DraftStep, 'done'>): DraftStep => STEPS[STEPS.indexOf(step) + 1] ?? 'done';

async function saveStep(accountId: string, draftId: string, step: Exclude<DraftStep, 'done'>, objectId: string): Promise<void> {
  const following = nextStep(step);
  await worker(accountId, (tx) => tx.$executeRaw`UPDATE meta_ad_drafts SET
      ${raw(ID_COLUMN[step])}=${objectId}, step=${following},
      status=CASE WHEN ${following}::text = 'done' THEN 'created' ELSE status END,
      completed_at=CASE WHEN ${following}::text = 'done' THEN now() ELSE completed_at END,
      last_error_code=NULL, updated_at=now()
    WHERE account_id=${accountId}::uuid AND id=${draftId}::uuid AND step=${step}`);
  if (following === 'done') {
    await pauseReplaced(accountId, draftId);
    // Show the new ad in Bodhinox right away.
    await worker(accountId, (tx) => tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,max_attempts) VALUES
        ('meta.ad_objects_sync',${accountId}::uuid,'{}'::jsonb,${`meta-ad-objects-created:${draftId}`},3)
      ON CONFLICT(dedupe_key) DO NOTHING`);
  }
}

/**
 * A finished replacement pauses the ad it replaces, through the change
 * pipeline (one intent, read-back), as the admin who asked while they are
 * still an admin. Never throws: the new ad is made either way, and a pause that
 * cannot be queued (already paused, a change open, not synced yet) is left to
 * the admin.
 */
async function pauseReplaced(accountId: string, draftId: string): Promise<void> {
  try {
    const [row] = await worker(accountId, (tx) => tx.$queryRaw<{ replaces_ad_id: string | null; requested_by: string; admin: boolean }[]>`
      SELECT d.replaces_ad_id, d.requested_by::text AS requested_by,
        EXISTS (SELECT 1 FROM account_memberships m WHERE m.account_id=d.account_id AND m.user_id=d.requested_by
          AND m.role IN ('owner','admin')) AS admin
      FROM meta_ad_drafts d WHERE d.account_id=${accountId}::uuid AND d.id=${draftId}::uuid`);
    if (!row?.replaces_ad_id || !row.admin) return;
    // Imported here: manage.ts reaches the job schedule, which must not load this module first.
    const { requestAdChange } = await import('./manage');
    await requestAdChange({ accountId, userId: row.requested_by, role: 'admin' }, { objectId: row.replaces_ad_id, field: 'status', value: 'PAUSED' });
  } catch (error) {
    console.error('[meta-ads] replaced ad not paused', error instanceof MetaAdsError ? error.code : error instanceof Error ? error.name : 'unknown');
  }
}

async function settle(accountId: string, draftId: string, status: 'failed' | 'unknown', code: string | null): Promise<void> {
  await worker(accountId, (tx) => tx.$executeRaw`UPDATE meta_ad_drafts SET status=${status}, last_error_code=${code},
      updated_at=now()
    WHERE account_id=${accountId}::uuid AND id=${draftId}::uuid AND status IN ('queued','queued_total','queued_sales','unknown')`);
}

const errorCode = (error: unknown): string | null => {
  const code = metaErrorCode(error);
  return code && /^[0-9:]{1,40}$/.test(code) ? code : error instanceof MetaApiError ? String(error.httpStatus).slice(0, 40) : null;
};

/** What an unclear step may have made at Meta: its name and, for a campaign, its objective, and not already another draft's. */
async function findMade(accountId: string, draft: DraftRow, step: Exclude<DraftStep, 'done'>, token: string): Promise<string[]> {
  const where = lookup(draft, step);
  if (!where) return [];
  const ids = await findCreatedByName(where.edge, where.parent, token, stepName(draft, step), draft.created_at,
    step === 'campaign' ? { kind: draft.kind, sales: salesGoal(draft) } : undefined);
  if (!ids.length) return [];
  const column = raw(ID_COLUMN[step]);
  const held = await worker(accountId, (tx) => tx.$queryRaw<{ id: string }[]>`SELECT ${column} AS id FROM meta_ad_drafts
    WHERE account_id=${accountId}::uuid AND id<>${draft.id}::uuid AND ${column} = ANY(${ids}::text[])`);
  return ids.filter((id) => !held.some((h) => h.id === id));
}

/** After an unclear send: one object found is adopted; none or several leave it unknown. */
async function readBack(accountId: string, draft: DraftRow, step: Exclude<DraftStep, 'done'>, token: string): Promise<'adopted' | 'unknown'> {
  const ids = await findMade(accountId, draft, step, token);
  if (ids.length !== 1) return 'unknown';
  await saveStep(accountId, draft.id, step, ids[0]);
  return 'adopted';
}

async function send(draft: DraftRow, step: Exclude<DraftStep, 'done'>, token: string, instagramUserId: string | null): Promise<{ id: string }> {
  const status = draft.publish ? 'ACTIVE' : 'PAUSED';
  switch (step) {
    case 'campaign':
      return createCampaign(draft.ad_account_id, token, { name: stepName(draft, step), kind: draft.kind, status, sales: salesGoal(draft) });
    case 'adset':
      return createAdSet(draft.ad_account_id, token, {
        name: stepName(draft, step), campaignId: draft.campaign_id!, kind: draft.kind, pageId: draft.page_id,
        dailyBudgetMinor: minor(draft.daily_budget_minor), lifetimeBudgetMinor: minor(draft.lifetime_budget_minor), runTimes: draft.run_times, startTime: draft.start_time.toISOString(),
        endTime: draft.end_time?.toISOString() ?? null, countries: draft.countries, ageMin: draft.age_min, ageMax: draft.age_max,
        genders: draft.genders, whatsappNumber: draft.whatsapp_number, status,
        audienceIds: draft.audience_ids, excludedAudienceIds: draft.excluded_audience_ids,
        placements: draft.placements, places: draft.places, interests: draft.interests, locales: draft.locales,
        bidCapMinor: draft.bid_cap_minor === null ? null : Number(draft.bid_cap_minor), sales: salesGoal(draft),
      });
    case 'creative':
      return createCreative(draft.ad_account_id, token, {
        name: stepName(draft, step), kind: draft.kind, pageId: draft.page_id, instagramUserId, primaryText: draft.primary_text,
        headline: draft.headline, description: draft.description, imageHash: draft.image_hash, linkUrl: draft.link_url,
        leadFormId: draft.lead_form_id, ctaType: draft.cta_type, welcomeMessage: draft.welcome_message,
        format: draft.format, videoId: draft.video_id, cards: draft.cards,
        placements: draft.placements, whatsappNumber: draft.whatsapp_number,
      });
    case 'ad':
      return createAd(draft.ad_account_id, token, { name: stepName(draft, step), adsetId: draft.adset_id!, creativeId: draft.creative_id!, status });
  }
}

/** meta.ad_create: runs the draft's remaining steps. */
export async function handleAdCreateJob(accountId: string, payload: Record<string, unknown>,
  attempt?: { attempts: number; maxAttempts: number }): Promise<void> {
  const draftId = typeof payload.draftId === 'string' && UUID.test(payload.draftId) ? payload.draftId : null;
  if (!draftId) throw new Error('Invalid ad create job');
  const lastAttempt = !!attempt && attempt.maxAttempts > 1 && attempt.attempts >= attempt.maxAttempts;

  for (let guard = 0; guard < STEPS.length; guard++) {
    const state = await worker(accountId, async (tx) => {
      const [draft] = await tx.$queryRaw<DraftRow[]>`SELECT ${raw(DRAFT_COLUMNS)} FROM meta_ad_drafts
        WHERE account_id=${accountId}::uuid AND id=${draftId}::uuid`;
      if (!draft || draft.status !== queuedAs(draft) || draft.step === 'done') return null;
      const step = draft.step as Exclude<DraftStep, 'done'>;
      const [intent] = await tx.$queryRaw<{ status: string }[]>`SELECT status FROM outbound_intents
        WHERE account_id=${accountId}::uuid AND idempotency_key=${`${accountId}:adcreate:${draftId}:${step}`}`;
      const conn = await loadActiveConnectionTx(tx, accountId, { adAccountId: draft.ad_account_id });
      const [login] = await tx.$queryRaw<LoginLimit[]>`SELECT id::text AS id, max_daily_budget_minor, budget_cap_needed FROM meta_ad_connections
        WHERE account_id=${accountId}::uuid AND id=${conn?.id ?? null}::uuid`;
      const limit = login && await spendLimitTx(tx, accountId, draft.ad_account_id, login);
      return { draft, step, cap: limit?.cap ?? null, capNeeded: limit?.needed === true, intent: intent?.status ?? null, conn, moneyMatches: await draftMoneyMatchesTx(tx, accountId, draft) };
    });
    if (!state) return;
    const { draft, step, cap, capNeeded, intent, conn, moneyMatches } = state;
    const key = `adcreate:${draftId}:${step}`;
    // 'dispatching' or 'unknown': a send may have reached Meta. 'accepted': dispatchOnce returns its result.
    const claimed = intent === 'dispatching' || intent === 'unknown';
    if (!conn?.userToken) return settle(accountId, draftId, claimed ? 'unknown' : 'failed', 'not_connected');
    const token = conn.userToken;
    if (claimed) {
      try {
        if ((await readBack(accountId, draft, step, token)) === 'adopted') continue;
        return settle(accountId, draftId, 'unknown', null);
      } catch (error) {
        console.error('[meta-ads] ad create read-back failed', metaErrorCode(error) ?? (error instanceof Error ? error.name : 'unknown'));
        if (!lastAttempt && !isMetaTokenInvalid(error)) throw error;
        return settle(accountId, draftId, 'unknown', null);
      }
    }
    // A draft stored before this was refused: nothing more is sent, so no ad ever runs on a wrong budget. A step Meta
    // already accepted is still recorded first.
    if (!moneyMatches && intent !== 'accepted') return settle(accountId, draftId, 'failed', 'currency_not_supported');
    // Accepted before its ad account came to a login that still needs its own daily limit: nothing more is sent.
    if (capNeeded && intent !== 'accepted') return settle(accountId, draftId, 'failed', 'limit_needed');
    // The budget against the daily limit as it is now: it may be new or lower since the ad was asked for. A total is accepted
    // for its dates: sent days late (a re-check), all of it would go out in what is left of them, so from the ad set on those
    // count. Also when the ad set is there already: without an ad it has spent nothing. A variant's ad set runs since its
    // first ad, and the variant shares its budget.
    if (!draft.variant_of && intent !== 'accepted') {
      const budget = { daily: minor(draft.daily_budget_minor), lifetime: minor(draft.lifetime_budget_minor) };
      const refusal = step !== 'campaign' && budget.lifetime !== null ? budgetRefusal(cap, draft, Date.now(), LATE_MS)
        : exceedsCap(minor(cap), budget, draft, draft.start_time.getTime()) ? 'over_budget_cap' : null;
      if (refusal) return settle(accountId, draftId, 'failed', refusal);
    }
    // Every earlier attempt failed before claiming a send: the last attempt never starts one.
    if (lastAttempt && intent !== 'accepted') return settle(accountId, draftId, 'failed', 'attempts_exhausted');
    if (!metaAdsManageEnabled() || missingCreateScopes(conn.scopes).length) return settle(accountId, draftId, 'failed', 'missing_scope');

    // The pixel is checked again right before a campaign or ad set for sales is sent: it must still be the ad account's.
    if (draft.sales_pixel_id && (step === 'campaign' || step === 'adset') && intent !== 'accepted') {
      let pixels: AdPixel[];
      try {
        pixels = await listAdPixels(draft.ad_account_id, token);
      } catch (error) {
        // Nothing was sent: a refusal by Meta ends it, anything else is tried again later.
        if (isMetaTokenInvalid(error) || (error instanceof MetaApiError && error.httpStatus < 500 && !isMetaThrottle(error))) return settle(accountId, draftId, 'failed', errorCode(error));
        throw error;
      }
      if (!pixels.some((p) => p.id === draft.sales_pixel_id)) return settle(accountId, draftId, 'failed', 'pixel_not_available');
    }

    if (step === 'creative' && draft.format === 'video' && draft.video_id) {
      let video: 'ready' | 'processing' | 'error';
      try {
        video = await getVideoStatus(draft.video_id, token);
      } catch (error) {
        if (isMetaTokenInvalid(error) || lastAttempt) return settle(accountId, draftId, 'failed', errorCode(error) ?? 'video_not_ready');
        throw error;
      }
      if (video === 'error') return settle(accountId, draftId, 'failed', 'video_error');
      // Still processing: nothing was sent; the job retries later.
      if (video === 'processing') {
        if (lastAttempt) return settle(accountId, draftId, 'failed', 'video_not_ready');
        throw new Error('Meta is still processing the video');
      }
    }
    try {
      let instagramUserId: string | null = null;
      if (step === 'creative' && draft.kind === 'instagram_direct') {
        instagramUserId = await getPageInstagramAccount(draft.page_id, token);
        if (!instagramUserId) return settle(accountId, draftId, 'failed', 'instagram_not_linked');
      }
      const result = await dispatchOnce(accountId, key, () => send(draft, step, token, instagramUserId), { retryRejected: true });
      await saveStep(accountId, draftId, step, result.id);
      continue;
    } catch (error) {
      if (error instanceof UncertainDispatchError) {
        console.error('[meta-ads] ad create outcome unknown; looking it up');
        try {
          if ((await readBack(accountId, draft, step, token)) === 'adopted') continue;
        } catch (lookupError) {
          console.error('[meta-ads] ad create read-back failed', metaErrorCode(lookupError) ?? 'unknown');
          if (!lastAttempt && !isMetaTokenInvalid(lookupError)) throw lookupError;
        }
        return settle(accountId, draftId, 'unknown', null);
      }
      if (error instanceof MetaApiError && error.httpStatus >= 400 && error.httpStatus < 500) {
        const code = errorCode(error);
        console.error('[meta-ads] ad create rejected', { step, code });
        // Rejected: nothing was made; the intent is 'failed' and a later attempt may claim it again.
        if (isMetaThrottle(error) && attempt && attempt.attempts < attempt.maxAttempts - 1) throw error;
        if (isMetaTokenInvalid(error)) {
          await worker(accountId, (tx) => markLoginInvalidTx(tx, accountId, conn.id, conn, code));
        }
        return settle(accountId, draftId, 'failed', code);
      }
      throw error;
    }
  }
}

/**
 * A total budget or sales draft whose job is gone: code from before those took it and left the draft alone (a rollback).
 * It gets one last attempt, which records what Meta already made and sends nothing new, so it ends 'failed' (an admin
 * can try again, checked anew) or 'unknown'. Called hourly by the ad object sync.
 */
export async function endStrandedDrafts(accountId: string, now: number = Date.now()): Promise<void> {
  await worker(accountId, (tx) => tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,max_attempts,attempts)
    SELECT ${AD_CREATE_JOB}, d.account_id, jsonb_build_object('draftId', d.id), 'adcreate:' || d.id || ':stranded:' || ${String(Math.floor(now / 3_600_000))},
      ${AD_CREATE_MAX_ATTEMPTS}, ${AD_CREATE_MAX_ATTEMPTS - 1}
    FROM meta_ad_drafts d WHERE d.account_id=${accountId}::uuid AND d.status IN ('queued_total','queued_sales') AND d.updated_at < now() - interval '1 hour'
      AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.tenant_id=d.account_id AND j.type=${AD_CREATE_JOB}
        AND j.status IN ('pending','running') AND j.payload->>'draftId' = d.id::text)
    ON CONFLICT(dedupe_key) DO NOTHING`);
}

// ---------------------------------------------------------------------------
// Admin follow-ups

async function adminDraft(actor: MetaAdsActor, draftId: string): Promise<DraftRow> {
  requireCreator(actor);
  if (!UUID.test(draftId)) throw new MetaAdsError('not_found');
  const [row] = await worker(actor.accountId, (tx) => tx.$queryRaw<DraftRow[]>`SELECT ${raw(DRAFT_COLUMNS)} FROM meta_ad_drafts
    WHERE account_id=${actor.accountId}::uuid AND id=${draftId}::uuid`, actor.userId);
  if (!row) throw new MetaAdsError('not_found');
  return row;
}

/**
 * An 'unknown' draft: looks the unclear step's object up again (a read). One
 * match is adopted and the remaining steps are queued; otherwise it stays
 * unknown for the admin to check in Ads Manager or discard.
 */
export async function recheckAdDraft(actor: MetaAdsActor, draftId: string): Promise<AdDraftDto> {
  const draft = await adminDraft(actor, draftId);
  if (draft.status !== 'unknown' || draft.step === 'done') return draftDto(draft);
  const conn = await worker(actor.accountId, (tx) => loadActiveConnectionTx(tx, actor.accountId, { adAccountId: draft.ad_account_id }), actor.userId);
  if (!conn?.userToken) throw new MetaAdsError('not_connected');
  const step = draft.step as Exclude<DraftStep, 'done'>;
  let found: string[];
  try {
    found = await findMade(actor.accountId, draft, step, conn.userToken);
  } catch (error) {
    console.error('[meta-ads] ad create re-check failed', metaErrorCode(error) ?? 'unknown');
    if (isMetaTokenInvalid(error)) throw new MetaAdsError('token_invalid');
    if (isMetaThrottle(error)) throw new MetaAdsError('rate_limited');
    throw new MetaAdsError('meta_error');
  }
  if (found.length === 1) {
    await worker(actor.accountId, async (tx) => {
      const following = nextStep(step);
      await tx.$executeRaw`UPDATE meta_ad_drafts SET ${raw(ID_COLUMN[step])}=${found[0]}, step=${following},
          status=CASE WHEN ${following}::text = 'done' THEN 'created' ELSE ${queuedAs(draft)} END,
          completed_at=CASE WHEN ${following}::text = 'done' THEN now() ELSE completed_at END, last_error_code=NULL, updated_at=now()
        WHERE account_id=${actor.accountId}::uuid AND id=${draftId}::uuid AND status='unknown' AND step=${step}`;
      if (following !== 'done') {
        await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,max_attempts)
          VALUES(${AD_CREATE_JOB},${actor.accountId}::uuid,${JSON.stringify({ draftId })}::jsonb,
            ${`adcreate:${draftId}:resume:${step}`},${AD_CREATE_MAX_ATTEMPTS})
          ON CONFLICT(dedupe_key) DO NOTHING`;
      }
      await audit(tx, actor, 'meta_ads.ad_create_recheck', draftId, { step, adopted: true });
    }, actor.userId);
  }
  return draftDto(await adminDraft(actor, draftId));
}

/** Gives up on a failed or unknown draft (admin). What Meta already made stays there, paused or as chosen. */
export async function discardAdDraft(actor: MetaAdsActor, draftId: string): Promise<AdDraftDto> {
  const draft = await adminDraft(actor, draftId);
  if (draft.status !== 'unknown' && draft.status !== 'failed') return draftDto(draft);
  await worker(actor.accountId, async (tx) => {
    await tx.$executeRaw`UPDATE meta_ad_drafts SET status='discarded', resolved_by=${actor.userId}::uuid, updated_at=now()
      WHERE account_id=${actor.accountId}::uuid AND id=${draftId}::uuid AND status IN ('unknown','failed')`;
    await audit(tx, actor, 'meta_ads.ad_create_discard', draftId, { previousStatus: draft.status, step: draft.step });
  }, actor.userId);
  return draftDto(await adminDraft(actor, draftId));
}

// ---------------------------------------------------------------------------
// Images

/** JPEG or PNG by their first bytes (the browser's declared type is not trusted). */
/** MP4 / MOV (ISO base media: 'ftyp' at byte 4) by their first bytes only. */
export function isAdVideo(bytes: Uint8Array): boolean {
  return bytes.length > 12 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70;
}

/** Uploads a video to a linked ad account's library (admin); the ad uses its id. */
export async function uploadVideoForAd(actor: MetaAdsActor, adAccountId: string, bytes: Uint8Array, name: string): Promise<{ id: string }> {
  requireCreator(actor);
  if (!META_ID.test(adAccountId)) throw new MetaAdsError('invalid_choice');
  const conn = await worker(actor.accountId, (tx) => adAccountLoginTx(tx, actor.accountId, adAccountId), actor.userId);
  if (missingCreateScopes(conn.scopes).length) throw new MetaAdsError('missing_scope');
  try {
    return await uploadAdVideo(adAccountId, conn.userToken, bytes, name);
  } catch (error) {
    console.error('[meta-ads] video upload failed', metaErrorCode(error) ?? (error instanceof Error ? error.name : 'unknown'));
    if (isMetaTokenInvalid(error)) throw new MetaAdsError('token_invalid');
    if (isMetaThrottle(error)) throw new MetaAdsError('rate_limited');
    throw new MetaAdsError('meta_error');
  }
}

export function isAdImage(bytes: Uint8Array): boolean {
  const jpeg = bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  const png = bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
  return jpeg || png;
}

/**
 * Uploads an ad image to a linked ad account's library (admin). Meta stores it
 * by content hash, so sending the same bytes twice is harmless: this is a plain
 * synchronous call, no intent needed.
 */
export async function uploadImageForAd(actor: MetaAdsActor, adAccountId: string, bytes: Buffer, name: string): Promise<{ hash: string; url: string | null }> {
  requireCreator(actor);
  if (!META_ID.test(adAccountId)) throw new MetaAdsError('invalid_choice');
  if (!bytes.length || bytes.length > MAX_IMAGE_BYTES) throw new MetaAdsError('invalid_request');
  const conn = await worker(actor.accountId, (tx) => adAccountLoginTx(tx, actor.accountId, adAccountId), actor.userId);
  try {
    return await uploadAdImage(adAccountId, conn.userToken, bytes.toString('base64'), name.replace(/[^\w.-]/g, '_').slice(0, 100) || 'image');
  } catch (error) {
    console.error('[meta-ads] ad image upload failed', metaErrorCode(error) ?? (error instanceof Error ? error.name : 'unknown'));
    if (isMetaTokenInvalid(error)) throw new MetaAdsError('token_invalid');
    if (isMetaThrottle(error)) throw new MetaAdsError('rate_limited');
    throw new MetaAdsError('meta_error');
  }
}

/**
 * Meta's targeting search for the Create ad dialog (admin): interests,
 * cities/regions or languages matching `query`. A read with the stored login;
 * the token never reaches the browser. The login is the one of the ad account; none given: the first.
 */
export async function searchAdTargeting(actor: MetaAdsActor, type: TargetingSearchType, query: string, adAccountId: string | null = null): Promise<TargetingOption[]> {
  requireCreator(actor);
  const q = query.trim().slice(0, 100);
  if (q.length < 2) return [];
  const conn = await worker(actor.accountId, (tx) => loadActiveConnectionTx(tx, actor.accountId, adAccountId ? { adAccountId } : 'first'), actor.userId);
  if (!conn?.userToken) throw new MetaAdsError('not_connected');
  try {
    return await searchTargeting(type, q, conn.userToken);
  } catch (error) {
    console.error('[meta-ads] targeting search failed', metaErrorCode(error) ?? (error instanceof Error ? error.name : 'unknown'));
    if (isMetaTokenInvalid(error)) throw new MetaAdsError('token_invalid');
    if (isMetaThrottle(error)) throw new MetaAdsError('rate_limited');
    throw new MetaAdsError('meta_error');
  }
}

/**
 * Meta's size estimate for the audience in the Create ad dialog (admin): a read
 * with the stored login for a linked ad account. Null when Meta gives no figure.
 */
export async function estimateAdReach(actor: MetaAdsActor, input: AdReachInput): Promise<ReachEstimate | null> {
  requireCreator(actor);
  const { conn, audiences } = await worker(actor.accountId, async (tx) => {
    const c = await adAccountLoginTx(tx, actor.accountId, input.adAccountId);
    return {
      conn: { userToken: c.userToken },
      audiences: await resolveAudiencesTx(tx, actor.accountId, input.adAccountId, input.audienceIds, input.excludedAudienceIds),
    };
  }, actor.userId);
  try {
    return await getReachEstimate(input.adAccountId, conn.userToken, { ...input, audienceIds: audiences.include, excludedAudienceIds: audiences.exclude });
  } catch (error) {
    console.error('[meta-ads] reach estimate failed', metaErrorCode(error) ?? (error instanceof Error ? error.name : 'unknown'));
    if (isMetaTokenInvalid(error)) throw new MetaAdsError('token_invalid');
    if (isMetaThrottle(error)) throw new MetaAdsError('rate_limited');
    throw new MetaAdsError('meta_error');
  }
}

// ---------------------------------------------------------------------------
// Duplicate and A/B variant (admin)

/** The connection checks every new ad needs, for the login that holds its ad account, inside the caller's worker transaction. */
async function lockCreatorConnectionTx(tx: TenantTransaction, accountId: string, adAccountId: string): Promise<{ id: string; cap: bigint | null }> {
  const [conn] = await tx.$queryRaw<{ id: string; status: string; page_id: string | null; scopes: string[]; max_daily_budget_minor: bigint | null; budget_cap_needed: boolean; holds: boolean }[]>`
    SELECT id::text AS id, status, page_id, scopes, max_daily_budget_minor, budget_cap_needed, ${holdsAdAccountSql(accountId, adAccountId)} AS holds FROM meta_ad_connections
    WHERE account_id=${accountId}::uuid AND status<>'disconnected' ORDER BY ${holdsAdAccountSql(accountId, adAccountId)} DESC, created_at LIMIT 1 FOR UPDATE`;
  if (!conn) throw new MetaAdsError('not_connected');
  if (conn.status === 'token_invalid') throw new MetaAdsError('token_invalid');
  if (conn.status !== 'active' || !conn.page_id) throw new MetaAdsError('not_connected');
  if (missingCreateScopes(conn.scopes).length) throw new MetaAdsError('missing_scope');
  // Its ad account is no longer linked: no other login makes the ad.
  if (!conn.holds) throw new MetaAdsError('invalid_choice');
  const limit = await spendLimitTx(tx, accountId, adAccountId, conn);
  if (limit.needed) throw new MetaAdsError('limit_needed');
  return { id: conn.id, cap: limit.cap };
}

const queueCreateTx = (tx: TenantTransaction, accountId: string, draftId: string) =>
  tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,max_attempts)
    VALUES(${AD_CREATE_JOB},${accountId}::uuid,${JSON.stringify({ draftId })}::jsonb,${`adcreate:${draftId}`},${AD_CREATE_MAX_ATTEMPTS})`;

/**
 * A paused copy of a draft as a new campaign, ad set and ad (same goal,
 * audience, budget, cost cap and creative). A start in the past starts now; an end less
 * than a day away is dropped. The workspace budget cap still applies. A total budget is meant for its dates: with less
 * than a day left the copy is refused, so it never runs without an end or on another kind of budget.
 */
export async function duplicateAdDraft(actor: MetaAdsActor, sourceId: string): Promise<AdDraftDto> {
  requireCreator(actor);
  if (!UUID.test(sourceId)) throw new MetaAdsError('not_found');
  return worker(actor.accountId, async (tx) => {
    const [source] = await tx.$queryRaw<DraftRow[]>`SELECT ${raw(DRAFT_COLUMNS)} FROM meta_ad_drafts
      WHERE account_id=${actor.accountId}::uuid AND id=${sourceId}::uuid`;
    if (!source) throw new MetaAdsError((await loadActiveConnectionTx(tx, actor.accountId, 'first')) ? 'not_found' : 'not_connected');
    const conn = await lockCreatorConnectionTx(tx, actor.accountId, source.ad_account_id);
    if (!(await draftMoneyMatchesTx(tx, actor.accountId, source))) throw new MetaAdsError('currency_not_supported');
    if (source.lifetime_budget_minor !== null && !adTotalBudgetEnabled()) throw new MetaAdsError('invalid_request');
    if (source.sales_pixel_id && !adSalesGoalEnabled()) throw new MetaAdsError('invalid_request');
    const refusal = budgetRefusal(conn.cap, source);
    if (refusal) throw new MetaAdsError(refusal);
    const name = `${source.name} (copy)`.slice(0, 200);
    const [row] = await tx.$queryRaw<DraftRow[]>`
      INSERT INTO meta_ad_drafts(account_id, connection_id, ad_account_id, page_id, kind, name, daily_budget_minor, currency,
        start_time, end_time, countries, age_min, age_max, genders, primary_text, headline, description, link_url, lead_form_id,
        cta_type, image_hash, image_url, whatsapp_number, welcome_message, publish, requested_by, audience_ids, excluded_audience_ids,
        format, video_id, cards, placements, interests, places, locales, bid_cap_minor, lifetime_budget_minor, run_times, sales_pixel_id, sales_event, status)
      SELECT account_id, ${conn.id}::uuid, ad_account_id, page_id, kind, ${name}, daily_budget_minor, currency,
        greatest(start_time, now()), CASE WHEN lifetime_budget_minor IS NOT NULL OR end_time > greatest(start_time, now()) + interval '1 day' THEN end_time END,
        countries, age_min, age_max, genders, primary_text, headline, description, link_url, lead_form_id, cta_type, image_hash,
        image_url, whatsapp_number, welcome_message, false, ${actor.userId}::uuid, audience_ids, excluded_audience_ids, format,
        video_id, cards, placements, interests, places, locales, bid_cap_minor, lifetime_budget_minor, run_times,
        sales_pixel_id, sales_event, ${queuedAs(source)}
      FROM meta_ad_drafts WHERE account_id=${actor.accountId}::uuid AND id=${sourceId}::uuid
      RETURNING ${raw(DRAFT_COLUMNS)}`;
    await queueCreateTx(tx, actor.accountId, row.id);
    await audit(tx, actor, 'meta_ads.ad_duplicate', row.id, { sourceId, ...(row.lifetime_budget_minor === null ? {} : { lifetimeBudgetMinor: minor(row.lifetime_budget_minor) }) });
    return draftDto(row);
  }, actor.userId);
}

export interface AdVariantInput {
  sourceId: string;
  name: string | null;
  primaryText: string;
  headline: string | null;
  description: string | null;
  imageHash: string;
  imageUrl: string | null;
  /** Pause the source ad once this one exists (an edit of a running ad). */
  replace: boolean;
}

export function parseAdVariantInput(body: unknown): AdVariantInput | null {
  if (!body || typeof body !== 'object') return null;
  const b = body as Record<string, unknown>;
  if (typeof b.sourceId !== 'string' || !UUID.test(b.sourceId)) return null;
  const name = optional(b.name, 200);
  const primaryText = text(b.primaryText, 2000, 1);
  const headline = optional(b.headline, 255);
  const description = optional(b.description, 255);
  if (name === undefined || !primaryText || headline === undefined || description === undefined) return null;
  if (typeof b.imageHash !== 'string' || !HASH.test(b.imageHash)) return null;
  const imageUrl = b.imageUrl === undefined || b.imageUrl === null || b.imageUrl === '' ? null : httpsLink(b.imageUrl);
  if (b.imageUrl && !imageUrl) return null;
  return { sourceId: b.sourceId, name, primaryText, headline, description, imageHash: b.imageHash, imageUrl, replace: b.replace === true };
}

/**
 * An A/B variant: a second ad with its own image and text in the ad set of an
 * ad already made from Bodhinox. Meta shares the ad set's budget between the
 * ads and favours the better one. It starts at the creative step. Only from an
 * image ad: the copy carries one image, so a video or carousel would be lost.
 */
export async function requestAdVariant(actor: MetaAdsActor, input: AdVariantInput): Promise<AdDraftDto> {
  requireCreator(actor);
  return worker(actor.accountId, async (tx) => {
    const [source] = await tx.$queryRaw<DraftRow[]>`SELECT ${raw(DRAFT_COLUMNS)} FROM meta_ad_drafts
      WHERE account_id=${actor.accountId}::uuid AND id=${input.sourceId}::uuid`;
    if (!source) throw new MetaAdsError((await loadActiveConnectionTx(tx, actor.accountId, 'first')) ? 'not_found' : 'not_connected');
    const conn = await lockCreatorConnectionTx(tx, actor.accountId, source.ad_account_id);
    if (!(await draftMoneyMatchesTx(tx, actor.accountId, source))) throw new MetaAdsError('currency_not_supported');
    if (source.status !== 'created' || !source.campaign_id || !source.adset_id) throw new MetaAdsError('invalid_choice');
    if (source.format !== 'image') throw new MetaAdsError('invalid_choice');
    if (input.replace && !source.ad_id) throw new MetaAdsError('invalid_choice');
    // An unclear create is looked up by name inside the ad set, so a variant never shares the source's name.
    let name = (input.name ?? `${source.name} · B`).slice(0, 200);
    if (name === source.name) name = `${source.name.slice(0, 196)} · B`;
    const [row] = await tx.$queryRaw<DraftRow[]>`
      INSERT INTO meta_ad_drafts(account_id, connection_id, ad_account_id, page_id, kind, name, daily_budget_minor, currency,
        start_time, end_time, countries, age_min, age_max, genders, primary_text, headline, description, link_url, lead_form_id,
        cta_type, image_hash, image_url, whatsapp_number, welcome_message, publish, requested_by, audience_ids, excluded_audience_ids,
        format, video_id, cards, placements, interests, places, locales, variant_of, campaign_id, adset_id, step, bid_cap_minor, replaces_ad_id,
        lifetime_budget_minor, run_times, sales_pixel_id, sales_event, status)
      SELECT account_id, ${conn.id}::uuid, ad_account_id, page_id, kind, ${name}, daily_budget_minor, currency,
        start_time, end_time, countries, age_min, age_max, genders, ${input.primaryText}, ${input.headline}, ${input.description},
        link_url, lead_form_id, cta_type, ${input.imageHash}, ${input.imageUrl}, whatsapp_number, welcome_message, publish,
        ${actor.userId}::uuid, audience_ids, excluded_audience_ids, 'image', NULL, NULL, placements, interests, places, locales,
        id, campaign_id, adset_id, 'creative', bid_cap_minor, ${input.replace ? source.ad_id : null},
        lifetime_budget_minor, run_times, sales_pixel_id, sales_event, ${queuedAs(source)}
      FROM meta_ad_drafts WHERE account_id=${actor.accountId}::uuid AND id=${input.sourceId}::uuid
      RETURNING ${raw(DRAFT_COLUMNS)}`;
    await queueCreateTx(tx, actor.accountId, row.id);
    await audit(tx, actor, input.replace ? 'meta_ads.ad_replace' : 'meta_ads.ad_variant', row.id, { sourceId: input.sourceId });
    return draftDto(row);
  }, actor.userId);
}

// ---------------------------------------------------------------------------
// Facebook Pages (admin)

/** The Facebook Pages the login of this ad account (none given: the first login) manages (ids and names only, never Page tokens).
 * `connected`: its leads reach this workspace. `first`, only when the login has further Pages: the one an ad without a choice runs from. */
export async function listAdPages(actor: MetaAdsActor, adAccountId: string | null = null): Promise<{ id: string; name: string | null; connected: boolean; first?: true }[]> {
  requireCreator(actor);
  const { conn, further } = await worker(actor.accountId, async (tx) => {
    const login = await loadActiveConnectionTx(tx, actor.accountId, adAccountId ? { adAccountId } : 'first');
    return { conn: login, further: !login ? [] : (await tx.$queryRaw<{ page_id: string }[]>`SELECT page_id FROM meta_ad_pages
      WHERE account_id=${actor.accountId}::uuid AND connection_id=${login.id}::uuid`).map((r) => r.page_id) };
  }, actor.userId);
  if (!conn?.userToken) throw new MetaAdsError('not_connected');
  try {
    const pages = await listPages(conn.userToken);
    return pages.map((p) => ({ id: p.id, name: p.name, connected: p.id === conn.pageId || further.includes(p.id),
      ...((further.length || metaAdsMultiLoginEnabled()) && p.id === conn.pageId ? { first: true as const } : {}) }));
  } catch (error) {
    console.error('[meta-ads] page list failed', metaErrorCode(error) ?? (error instanceof Error ? error.name : 'unknown'));
    if (isMetaTokenInvalid(error)) throw new MetaAdsError('token_invalid');
    if (isMetaThrottle(error)) throw new MetaAdsError('rate_limited');
    throw new MetaAdsError('meta_error');
  }
}

/** The pixels of a linked ad account, for a website ad aimed at sales (admin, a read at Meta). */
export async function listPixelsForAd(actor: MetaAdsActor, adAccountId: string): Promise<AdPixel[]> {
  requireCreator(actor);
  const token = await worker(actor.accountId, async (tx) => (await adAccountLoginTx(tx, actor.accountId, adAccountId)).userToken, actor.userId);
  try {
    return await listAdPixels(adAccountId, token);
  } catch (error) {
    console.error('[meta-ads] pixel list failed', metaErrorCode(error) ?? (error instanceof Error ? error.name : 'unknown'));
    if (isMetaTokenInvalid(error)) throw new MetaAdsError('token_invalid');
    if (isMetaThrottle(error)) throw new MetaAdsError('rate_limited');
    throw new MetaAdsError('meta_error');
  }
}

/** The chosen Page: one the login manages now, and a connected one for the kinds that need that. */
async function checkedPage(actor: MetaAdsActor, adAccountId: string, pageId: string, kind: AdKind): Promise<string> {
  const page = (await listAdPages(actor, adAccountId)).find((p) => p.id === pageId);
  if (!page) throw new MetaAdsError('invalid_choice');
  if (!page.connected && CONNECTED_PAGE_KINDS.includes(kind)) throw new MetaAdsError('invalid_choice');
  return page.id;
}

// ---------------------------------------------------------------------------
// Lead form builder (admin)

export function parseLeadFormInput(body: unknown): LeadFormInput | null {
  if (!body || typeof body !== 'object') return null;
  const b = body as Record<string, unknown>;
  const name = text(b.name, 100, 1);
  const questions = Array.isArray(b.questions) ? [...new Set(b.questions)] : [];
  if (!questions.length || !questions.every((q) => (LEAD_QUESTION_TYPES as readonly unknown[]).includes(q))) return null;
  // A lead needs a way back: a phone number or an email.
  if (!questions.includes('PHONE') && !questions.includes('EMAIL')) return null;
  const custom = Array.isArray(b.customQuestions) ? b.customQuestions : [];
  if (custom.length > 5) return null;
  const customQuestions: LeadFormInput['customQuestions'] = [];
  for (const q of custom) {
    // A string is a short answer; { label, options } is multiple choice.
    const choice = q && typeof q === 'object' ? q as { label?: unknown; options?: unknown } : null;
    const label = text(choice ? choice.label : q, 200, 1);
    if (!label) return null;
    if (!choice) { customQuestions.push(label); continue; }
    if (!Array.isArray(choice.options) || choice.options.length < 2 || choice.options.length > 10) return null;
    const options = choice.options.map((o) => text(o, 100, 1));
    if (!options.every((o): o is string => !!o) || new Set(options.map((o) => o.toLowerCase())).size !== options.length) return null;
    customQuestions.push({ label, options });
  }
  let intro: LeadFormInput['intro'] = null;
  if (b.intro !== undefined && b.intro !== null) {
    const card = b.intro as { title?: unknown; text?: unknown };
    const title = text(card.title, 60, 1);
    const content = text(card.text, 200, 1);
    if (!title || !content) return null;
    intro = { title, text: content };
  }
  const privacyUrl = httpsLink(b.privacyUrl);
  const privacyText = text(b.privacyText ?? 'Privacy policy', 70, 1);
  const thankYouTitle = text(b.thankYouTitle ?? 'Thanks, we will be in touch', 60, 1);
  const thankYouBody = text(b.thankYouBody ?? 'We will contact you soon.', 160, 1);
  const websiteUrl = b.websiteUrl === undefined || b.websiteUrl === null || b.websiteUrl === '' ? null : httpsLink(b.websiteUrl);
  if (!name || !privacyUrl || !privacyText || !thankYouTitle || !thankYouBody || (b.websiteUrl && !websiteUrl)) return null;
  // Without a choice, a website link alone still means the website button.
  const button = b.button === undefined || b.button === null ? (websiteUrl ? 'website' : 'none') : LEAD_FORM_BUTTONS.find((x) => x === b.button);
  if (!button || (button === 'website' && !websiteUrl)) return null;
  const higherIntent = b.higherIntent === true;
  return { name, questions: questions as LeadQuestionType[], customQuestions, higherIntent, intro, privacyUrl, privacyText, thankYouTitle, thankYouBody, button, websiteUrl: button === 'website' ? websiteUrl : null };
}

/**
 * Makes a Meta instant form on a connected Page: the chosen one of the ad account's login, else its first one (no ad account: the first login). Names are unique per Page
 * here: an existing form with the name is refused, and after an unclear
 * outcome the form is looked up by name instead of being made twice.
 */
export async function createPageLeadForm(actor: MetaAdsActor, input: LeadFormInput,
  at: { adAccountId?: string; pageId?: string } = {}): Promise<{ id: string; name: string }> {
  requireCreator(actor);
  const conn = await worker(actor.accountId, async (tx) => {
    if (at.adAccountId) return loadActiveConnectionTx(tx, actor.accountId, { adAccountId: at.adAccountId }, at.pageId);
    // The first login also when it has expired: the form is then refused, never made on another login's Page.
    const [first] = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM meta_ad_connections
      WHERE account_id=${actor.accountId}::uuid AND status IN ('active','token_invalid') ORDER BY created_at, id LIMIT 1`;
    return first ? loadActiveConnectionTx(tx, actor.accountId, { connectionId: first.id }, at.pageId) : null;
  }, actor.userId);
  if (!conn?.pageToken || !conn.pageId) throw new MetaAdsError('not_connected');
  if (missingCreateScopes(conn.scopes).length) throw new MetaAdsError('missing_scope');
  const byName = async () => (await listLeadForms(conn.pageId!, conn.pageToken!)).filter((form) => form.name === input.name);
  try {
    if ((await byName()).length) throw new MetaAdsError('name_taken');
    const made = await createLeadForm(conn.pageId, conn.pageToken, input);
    await worker(actor.accountId, (tx) => audit(tx, actor, 'meta_ads.lead_form_create', made.id, { questions: input.questions.length + input.customQuestions.length }), actor.userId);
    return { id: made.id, name: input.name };
  } catch (error) {
    if (error instanceof MetaAdsError) throw error;
    console.error('[meta-ads] lead form create failed', metaErrorCode(error) ?? (error instanceof Error ? error.name : 'unknown'));
    if (isMetaTokenInvalid(error)) throw new MetaAdsError('token_invalid');
    if (isMetaThrottle(error)) throw new MetaAdsError('rate_limited');
    if (!(error instanceof MetaApiError && error.httpStatus >= 400 && error.httpStatus < 500)) {
      // Unclear: Meta may have made it.
      const found = await byName().catch(() => []);
      if (found.length === 1) return { id: found[0].id, name: input.name };
    }
    throw new MetaAdsError('meta_error');
  }
}
