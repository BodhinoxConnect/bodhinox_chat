/**
 * Where a visitor of the shop comes from, for the sections that are only for some of them. The shop's pages are the same for everyone and kept
 * for all, so this is worked out in the browser and nothing of it is sent. Pure and client-safe.
 */
import { VISITOR_PLACES, type SectionVisitors, type VisitorPlace } from './shop-sections';

/** What is known of this visit: the places it comes from and those of the shop's own campaign words that were in the address, in small letters. */
export interface Visit { from: VisitorPlace[]; words: string[] }

/** What campaigns call each place, as a word of utm_source: "wa", "ig_story", "Google-Ads". */
const SOURCES: Record<VisitorPlace, readonly string[]> = {
  whatsapp: ['whatsapp', 'wa'], instagram: ['instagram', 'ig', 'insta'], facebook: ['facebook', 'fb'], google: ['google', 'googleads', 'adwords'], youtube: ['youtube', 'yt'],
};
/** Their sites and, for android-app:// addresses, their apps. Google's other sites (mail, documents) are not a search. */
const SITES: Record<VisitorPlace, RegExp> = {
  whatsapp: /^((.+\.)?whatsapp\.com|wa\.me|com\.whatsapp(\.w4b)?)$/,
  instagram: /^((.+\.)?instagram\.com|com\.instagram\.android)$/,
  facebook: /^((.+\.)?facebook\.com|fb\.(com|me)|com\.facebook\.(katana|lite))$/,
  google: /^((www\.)?google\.(com?\.)?[a-z]{2,3}|com\.google\.android\.googlequicksearchbox)$/,
  youtube: /^((.+\.)?youtube\.com|youtu\.be|com\.google\.android\.youtube)$/,
};

/** `search`: the address from "?" on. `wanted`: the campaign words that the shop's sections ask for. */
export function visitOf(search: string, referrer: string, wanted: readonly string[]): Visit {
  const params = new URLSearchParams(search), read = (key: string) => (params.get(key) ?? '').trim().toLowerCase();
  const source = read('utm_source'), campaign = read('utm_campaign'), names = source.split(/[^a-z0-9]+/);
  let host = '';
  try { host = new URL(referrer).hostname.toLowerCase(); } catch { /* none, or not an address */ }
  return {
    from: VISITOR_PLACES.filter((place) => names.some((name) => SOURCES[place].includes(name)) || SITES[place].test(host)),
    words: [...new Set(wanted.map((word) => word.toLowerCase()))].filter((word) => !!word && (word === source || word === campaign)),
  };
}

/** Whether a section is for this visit. */
export const isFor = ({ words = [], from = [] }: SectionVisitors, visit: Visit): boolean =>
  from.some((place) => visit.from.includes(place)) || words.some((word) => visit.words.includes(word.toLowerCase()));
