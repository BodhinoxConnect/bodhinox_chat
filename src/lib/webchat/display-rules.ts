// V1.2 website chat (v1.2-w7): where, when and how a widget appears (web_widgets.display_rules).
// One pure module for the server, the Settings tab and the loader (which bundles it by relative path),
// so it imports nothing. Display only: no route allows or refuses anything because of these rules.
// Page patterns are matched by a hand-written '*' glob, never by a regular expression built from input.

export const MAX_PATTERNS = 30;
export const PATTERN_MAX = 200;
export const MAX_STARS = 5;
export const OFFSET_MAX = 200;
export const TEASER_MAX = 120;
export const SECONDS_MAX = 600;
const PATH_LIMIT = 2048;
const TEASER_SECONDS = 5;
const OFFSET = 20;

export type PageMode = 'all' | 'only' | 'except';
export type DeviceRule = 'all' | 'desktop' | 'mobile';
export type Side = 'right' | 'left';
export interface PageRules { mode: PageMode; patterns: string[] }

export interface DisplayRules {
  pages: PageRules;
  devices: DeviceRule;
  position: { side: Side; offset_x: number; offset_y: number };
  launcher: 'show' | 'hide';
  auto_open: { after_seconds: number | null; scroll_percent: number | null };
  teaser: { enabled: boolean; text: string; after_seconds: number };
  /** 'working_hours': only during the workspace's inbox working hours (a visitor with a chat always sees it). */
  schedule: 'always' | 'working_hours';
}

/** What GET config carries for the loader. */
export interface PublicDisplay {
  pages: PageRules;
  devices: DeviceRule;
  side: Side;
  x: number;
  y: number;
  launcher: 'show' | 'hide';
  auto: { seconds: number | null; scroll: number | null };
  teaser: { text: string; seconds: number } | null;
  off_hours: boolean;
}

/** The widget as it was before display rules; an empty stored object reads as this. */
export const DEFAULT_DISPLAY_RULES: DisplayRules = {
  pages: { mode: 'all', patterns: [] }, devices: 'all', position: { side: 'right', offset_x: OFFSET, offset_y: OFFSET }, launcher: 'show',
  auto_open: { after_seconds: null, scroll_percent: null }, teaser: { enabled: false, text: '', after_seconds: TEASER_SECONDS }, schedule: 'always',
};

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const obj = (v: unknown): Obj => (isObj(v) ? v : {});
const isInt = (v: unknown, min: number, max: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
const int = <T>(v: unknown, min: number, max: number, or: T): number | T => (isInt(v, min, max) ? v : or);
const isOneOf = <T extends string>(v: unknown, options: readonly T[]): v is T => options.indexOf(v as T) >= 0;
const oneOf = <T extends string>(v: unknown, options: readonly T[], or: T): T => (isOneOf(v, options) ? v : or);

const PAGE_MODES = ['all', 'only', 'except'] as const;
const DEVICES = ['all', 'desktop', 'mobile'] as const;
const SIDES = ['right', 'left'] as const;
const LAUNCHERS = ['show', 'hide'] as const;
const SCHEDULES = ['always', 'working_hours'] as const;

// Control characters, line separators and lone surrogates (jsonb refuses those).
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\ud800-\udfff]/u;

/** A page pattern as stored, or null: a path (a full address keeps only its path) with up to five '*'. */
export function normalizePattern(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  let p = input.trim();
  const site = /^https?:\/\/[^/?#]*/i.exec(p);
  if (site) p = p.slice(site[0].length);
  p = p.split(/[?#]/)[0].replace(/\*+/g, '*');
  if (site && !p) p = '/';
  if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
  if (!/^[/*]/.test(p) || /[\s\\]/.test(p) || UNSAFE.test(p) || p.length > PATTERN_MAX || p.split('*').length - 1 > MAX_STARS) return null;
  return p;
}

// location.pathname is percent-encoded (a link's own escapes keep their case), while an owner types /café;
// both sides are compared encoded, with upper-case escapes.
const encoded = (text: string) => {
  try { return text.replace(/[^\u0000-\u007f]+/g, encodeURIComponent).replace(/%[0-9a-f]{2}/gi, (escape) => escape.toUpperCase()); } catch { return text; }
};

/**
 * Whether a path matches a pattern: '*' is any run of characters (including '/'), everything else is
 * literal and case-sensitive. Two pointers with one backtrack point, so at most pattern x path steps.
 */
export function matchPattern(pattern: string, path: string): boolean {
  const p = encoded(pattern);
  let s = encoded(path.split(/[?#]/)[0]).slice(0, PATH_LIMIT);
  if (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  let i = 0, j = 0, star = -1, mark = 0;
  while (i < s.length) {
    if (p[j] === '*') { star = j++; mark = i; }
    else if (p[j] === s[i]) { i++; j++; }
    else if (star >= 0) { j = star + 1; i = ++mark; }
    else return false;
  }
  while (p[j] === '*') j++;
  return j === p.length;
}

/** 'only' with no patterns shows everywhere, so an unfinished list never hides the widget by accident. */
export function pageAllowed(pages: PageRules, path: string): boolean {
  if (pages.mode === 'all' || !pages.patterns.length) return true;
  return pages.patterns.some((pattern) => matchPattern(pattern, path)) === (pages.mode === 'only');
}

function readPages(raw: unknown): PageRules {
  const v = obj(raw);
  const patterns: string[] = [];
  for (const item of Array.isArray(v.patterns) ? v.patterns : []) {
    const pattern = normalizePattern(item);
    if (pattern && patterns.length < MAX_PATTERNS && patterns.indexOf(pattern) < 0) patterns.push(pattern);
  }
  return { mode: oneOf(v.mode, PAGE_MODES, 'all'), patterns };
}

const teaserText = (v: unknown): string | null => {
  if (typeof v !== 'string') return null;
  const text = v.trim();
  return text.length <= TEASER_MAX && !UNSAFE.test(text) ? text : null;
};

/** The stored rules; each malformed field falls back to its own default. */
export function parseDisplayRules(raw: unknown): DisplayRules {
  const v = obj(raw), position = obj(v.position), auto = obj(v.auto_open), teaser = obj(v.teaser);
  return {
    pages: readPages(v.pages),
    devices: oneOf(v.devices, DEVICES, 'all'),
    position: { side: oneOf(position.side, SIDES, 'right'), offset_x: int(position.offset_x, 0, OFFSET_MAX, OFFSET),
      offset_y: int(position.offset_y, 0, OFFSET_MAX, OFFSET) },
    launcher: oneOf(v.launcher, LAUNCHERS, 'show'),
    auto_open: { after_seconds: int(auto.after_seconds, 1, SECONDS_MAX, null), scroll_percent: int(auto.scroll_percent, 1, 100, null) },
    teaser: { enabled: teaser.enabled === true, text: teaserText(teaser.text) ?? '',
      after_seconds: int(teaser.after_seconds, 0, SECONDS_MAX, TEASER_SECONDS) },
    schedule: oneOf(v.schedule, SCHEDULES, 'always'),
  };
}

const hasExactly = (v: unknown, keys: readonly string[]): v is Obj =>
  isObj(v) && Object.keys(v).length === keys.length && keys.every((key) => Object.prototype.hasOwnProperty.call(v, key));

/** The whole object an admin saves, normalised; null when any part of it is missing, unknown or out of range. */
export function parseDisplayRulesInput(body: unknown): DisplayRules | null {
  if (!hasExactly(body, ['pages', 'devices', 'position', 'launcher', 'auto_open', 'teaser', 'schedule'])) return null;
  const { pages, devices, position, launcher, auto_open: auto, teaser, schedule } = body;
  if (!hasExactly(pages, ['mode', 'patterns']) || !hasExactly(position, ['side', 'offset_x', 'offset_y'])
    || !hasExactly(auto, ['after_seconds', 'scroll_percent']) || !hasExactly(teaser, ['enabled', 'text', 'after_seconds'])) return null;
  if (!isOneOf(pages.mode, PAGE_MODES) || !isOneOf(devices, DEVICES) || !isOneOf(position.side, SIDES)
    || !isOneOf(launcher, LAUNCHERS) || !isOneOf(schedule, SCHEDULES)) return null;
  if (!Array.isArray(pages.patterns) || pages.patterns.length > MAX_PATTERNS || pages.patterns.some((item) => !normalizePattern(item))) return null;
  if (!isInt(position.offset_x, 0, OFFSET_MAX) || !isInt(position.offset_y, 0, OFFSET_MAX)) return null;
  if (auto.after_seconds !== null && !isInt(auto.after_seconds, 1, SECONDS_MAX)) return null;
  if (auto.scroll_percent !== null && !isInt(auto.scroll_percent, 1, 100)) return null;
  if (typeof teaser.enabled !== 'boolean' || teaserText(teaser.text) === null || !isInt(teaser.after_seconds, 0, SECONDS_MAX)) return null;
  // Everything is valid, so the tolerant reader only normalises (patterns, duplicates, the trimmed text).
  return parseDisplayRules(body);
}

/** The block GET config serves. `teaserText` is the built-in wording, used when the owner wrote none. */
export function publicDisplay(rules: DisplayRules, opts: { away: boolean; teaserText: string }): PublicDisplay {
  return {
    pages: { mode: rules.pages.mode, patterns: rules.pages.patterns }, devices: rules.devices,
    side: rules.position.side, x: rules.position.offset_x, y: rules.position.offset_y, launcher: rules.launcher,
    auto: { seconds: rules.auto_open.after_seconds, scroll: rules.auto_open.scroll_percent },
    teaser: rules.teaser.enabled ? { text: rules.teaser.text || opts.teaserText, seconds: rules.teaser.after_seconds } : null,
    off_hours: rules.schedule === 'working_hours' && opts.away,
  };
}

/** The loader's reader of that block: never null, so a config without it is the widget as before. */
export function parsePublicDisplay(raw: unknown): PublicDisplay {
  const v = obj(raw), auto = obj(v.auto), teaser = obj(v.teaser);
  const text = teaserText(teaser.text);
  return {
    pages: readPages(v.pages), devices: oneOf(v.devices, DEVICES, 'all'), side: oneOf(v.side, SIDES, 'right'),
    x: int(v.x, 0, OFFSET_MAX, OFFSET), y: int(v.y, 0, OFFSET_MAX, OFFSET), launcher: oneOf(v.launcher, LAUNCHERS, 'show'),
    auto: { seconds: int(auto.seconds, 1, SECONDS_MAX, null), scroll: int(auto.scroll, 1, 100, null) },
    teaser: text ? { text, seconds: int(teaser.seconds, 0, SECONDS_MAX, TEASER_SECONDS) } : null,
    off_hours: v.off_hours === true,
  };
}

/** Whether the widget exists on this page for this visitor. */
export function shouldShow(display: PublicDisplay, at: { path: string; mobile: boolean; hasChat: boolean }): boolean {
  return pageAllowed(display.pages, at.path)
    && (display.devices === 'all' || (display.devices === 'mobile') === at.mobile)
    && (!display.off_hours || at.hasChat);
}

/** The visitor's own calendar day, for the once-a-day flags. */
export function dayKey(date: Date): string {
  const two = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}
