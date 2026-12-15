// Khaga Support page notes: the optional location fields of an annotation (support-link/v1,
// docs/support-link/support-link-v1.md "Annotation location fields"). No server imports: the browser
// shortens values with the same limits before saving, the server cleans them with cleanDetails, and
// the support app runs the same cleaning (bodhinox_connect_test server/cs/annotations.js).
//
// Cleaning: strings trimmed to one line without control characters; unknown keys dropped; a value
// over its limit, off its pattern or enum, or that looks like an email address or a phone number is
// dropped. A bad value never refuses the note.

export const QUERY_KEYS = ["tab", "view", "channel", "filter", "status", "kind", "section", "step", "mode"] as const;
export const REPORT_KINDS = ["bug", "idea", "question"] as const;
const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;

export const LOCATION_LIMITS = {
  area: 80, crumbs: 8, crumb: 60, files: 5, file: 160, route: 160, queryKeys: 6, queryValue: 40, tab: 60, dialog: 80,
  testid: 80, areaPath: 300, role: 30, name: 80, locale: 10, pageRole: 20, errors: 10, errorName: 60, errorSource: 160,
  report: 500,
} as const;

/** The JSON size all annotations of one message must stay within (the DB check and the support app allow 96,000). */
export const ANNOTATIONS_BUDGET = 90_000;

export type ReportKind = (typeof REPORT_KINDS)[number];
export interface AnnotationLocation {
  area: string | null; crumbs: string[]; files: string[]; route: string | null;
  query: Record<string, string>; tab: string | null; dialog: string | null;
}
export interface AnnotationLocator { testid: string | null; areaPath: string | null; role: string | null; name: string | null }
export interface AnnotationPage {
  build: string | null; theme: "light" | "dark" | null; locale: string | null;
  device: "phone" | "tablet" | "desktop" | null; role: string | null;
}
export type AnnotationError =
  | { type: "console"; at: string; name: string; source: string | null }
  | { type: "network"; at: string; method: (typeof METHODS)[number]; route: string; status: number };
export interface AnnotationReport { kind: ReportKind | null; did: string | null; expected: string | null; happened: string | null }
/** The optional location fields of one annotation (each absent when it has nothing). */
export interface AnnotationDetails {
  location?: AnnotationLocation; locator?: AnnotationLocator; page?: AnnotationPage;
  errors?: AnnotationError[]; report?: AnnotationReport;
}
export const DETAIL_KEYS = ["location", "locator", "page", "errors", "report"] as const;

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const EMAIL_RE = /[^\s@]+@[^\s@]+\.[^\s@]+/;
const UUID_ANY = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/** An email address, or ten or more digits in one run (dates and times taken out first). */
export function looksPersonal(s: string): boolean {
  if (EMAIL_RE.test(s)) return true;
  const rest = s.replace(/\b\d{4}-\d{2}-\d{2}(?:[T ]\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z?)?\b/g, " ").replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, " ");
  for (const m of rest.match(/\+?\d[\d\s().-]*\d/g) ?? []) if (m.replace(/\D/g, "").length >= 10) return true;
  return false;
}

// Control characters, and the line and paragraph separators (U+2028, U+2029).
const CONTROL = new RegExp(`[\\u0000-\\u001f\\u007f-\\u009f${String.fromCharCode(0x2028, 0x2029)}]+`, "g");
const oneLine = (v: string) => v.replace(CONTROL, " ").replace(/\s+/g, " ").trim();

/** One-line text of 1..max characters that is not personal, or null. */
export function text(v: unknown, max: number): string | null {
  if (typeof v !== "string") return null;
  const s = oneLine(v);
  if (!s || s.length > max || looksPersonal(s)) return null;
  return s;
}

/** The browser's side: one line, shortened to max (with an ellipsis) so the cleaning never drops it for length. */
export function clip(v: string | null | undefined, max: number): string | null {
  if (typeof v !== "string") return null;
  const s = oneLine(v);
  if (!s) return null;
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
}

const pattern = (v: unknown, max: number, re: RegExp) => { const s = text(v, max); return s !== null && re.test(s) ? s : null; };

/** A route pattern: the path only, UUIDs and numeric segments replaced with [id]. */
export function routePattern(v: unknown, max: number = LOCATION_LIMITS.route): string | null {
  if (typeof v !== "string") return null;
  let p = v.trim().split(/[?#]/)[0];
  if (/^https?:\/\//i.test(p)) { try { p = new URL(p).pathname; } catch { return null; } }
  p = p.replace(UUID_ANY, "[id]").split("/").map((seg) => (/^\d+$/.test(seg) ? "[id]" : seg)).join("/");
  return pattern(p, max, /^\/[A-Za-z0-9_\-./[\]()@:~]*$/);
}

export const AREA_RE = /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/;
export const FILE_RE = /^src\/[A-Za-z0-9_\-./[\]()@]+$/;
const ROLE_RE = /^[a-z][a-z-]{0,29}$/i;
const UUID_ONE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/** A query value worth keeping: not a number and not an id. */
export const plainQueryValue = (v: string) => !/^\d+$/.test(v) && !UUID_ONE.test(v);

function cleanLocation(l: unknown): AnnotationLocation | undefined {
  if (!isObj(l)) return undefined;
  const crumbs = (Array.isArray(l.crumbs) ? l.crumbs : []).map((c) => text(c, LOCATION_LIMITS.crumb))
    .filter((c): c is string => !!c).slice(0, LOCATION_LIMITS.crumbs);
  const files = (Array.isArray(l.files) ? l.files : []).map((f) => pattern(f, LOCATION_LIMITS.file, FILE_RE))
    .filter((f): f is string => !!f && !f.split("/").includes(".."));
  const query: Record<string, string> = {};
  if (isObj(l.query)) {
    for (const k of QUERY_KEYS) {
      if (Object.keys(query).length >= LOCATION_LIMITS.queryKeys) break;
      const v = text(l.query[k], LOCATION_LIMITS.queryValue);
      if (v && plainQueryValue(v)) query[k] = v;
    }
  }
  const out: AnnotationLocation = {
    area: pattern(l.area, LOCATION_LIMITS.area, AREA_RE), crumbs, files: [...new Set(files)].slice(0, LOCATION_LIMITS.files),
    route: routePattern(l.route), query, tab: text(l.tab, LOCATION_LIMITS.tab), dialog: text(l.dialog, LOCATION_LIMITS.dialog),
  };
  return out.area || crumbs.length || out.files.length || out.route || out.tab || out.dialog || Object.keys(query).length ? out : undefined;
}

function cleanLocator(l: unknown): AnnotationLocator | undefined {
  if (!isObj(l)) return undefined;
  const out: AnnotationLocator = {
    testid: pattern(l.testid, LOCATION_LIMITS.testid, /^[A-Za-z0-9_.:-]+$/),
    areaPath: pattern(l.areaPath, LOCATION_LIMITS.areaPath, /^[A-Za-z0-9 >:()\-_.#[\]="']+$/),
    role: pattern(l.role, LOCATION_LIMITS.role, ROLE_RE),
    name: text(l.name, LOCATION_LIMITS.name),
  };
  return Object.values(out).some(Boolean) ? out : undefined;
}

function cleanPage(p: unknown): AnnotationPage | undefined {
  if (!isObj(p)) return undefined;
  const build = pattern(p.build, 40, /^[0-9a-f]{7,40}$/i);
  const out: AnnotationPage = {
    build: build && build.toLowerCase(),
    theme: p.theme === "light" || p.theme === "dark" ? p.theme : null,
    locale: pattern(p.locale, LOCATION_LIMITS.locale, /^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8})*$/),
    device: p.device === "phone" || p.device === "tablet" || p.device === "desktop" ? p.device : null,
    role: pattern(p.role, LOCATION_LIMITS.pageRole, /^[a-z][a-z_-]*$/i),
  };
  return Object.values(out).some(Boolean) ? out : undefined;
}

function at(v: unknown): string | null {
  if (typeof v !== "string" || v.length > 40) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** A console source as file:line, path only: no origin, no query. */
export function sourcePath(v: unknown): string | null {
  let source = typeof v === "string" ? v.trim().replace(/\?[^:]*(?=(?::\d+)+$)|[?#].*$/, "") : null;
  if (source && /^https?:\/\//i.test(source)) source = source.replace(/^https?:\/\/[^/]+/i, "");
  return pattern(source, LOCATION_LIMITS.errorSource, /^[A-Za-z0-9_\-./[\]()@:~]+$/);
}

function cleanError(e: unknown): AnnotationError | null {
  if (!isObj(e)) return null;
  const when = at(e.at);
  if (!when) return null;
  if (e.type === "network") {
    const route = routePattern(e.route);
    const method = METHODS.find((m) => m === e.method);
    if (!method || !route || typeof e.status !== "number" || !Number.isInteger(e.status) || e.status < 0 || e.status > 599) return null;
    return { type: "network", at: when, method, route, status: e.status };
  }
  if (e.type === "console") {
    const name = pattern(e.name, LOCATION_LIMITS.errorName, /^[A-Za-z0-9_$.: -]+$/);
    if (!name) return null;
    return { type: "console", at: when, name, source: sourcePath(e.source) };
  }
  return null;
}

function cleanReport(r: unknown): AnnotationReport | undefined {
  if (!isObj(r)) return undefined;
  const out: AnnotationReport = {
    kind: REPORT_KINDS.find((k) => k === r.kind) ?? null,
    did: text(r.did, LOCATION_LIMITS.report), expected: text(r.expected, LOCATION_LIMITS.report), happened: text(r.happened, LOCATION_LIMITS.report),
  };
  return Object.values(out).some(Boolean) ? out : undefined;
}

/** The location fields of a body, cleaned: anything missing or bad is left out, never refused. */
export function cleanDetails(v: Record<string, unknown>): AnnotationDetails {
  const out: AnnotationDetails = {};
  const location = cleanLocation(v.location);
  const locator = cleanLocator(v.locator);
  const page = cleanPage(v.page);
  const errors = (Array.isArray(v.errors) ? v.errors : []).map(cleanError).filter((e): e is AnnotationError => !!e).slice(-LOCATION_LIMITS.errors);
  const report = cleanReport(v.report);
  if (location) out.location = location;
  if (locator) out.locator = locator;
  if (page) out.page = page;
  if (errors.length) out.errors = errors;
  if (report) out.report = report;
  return out;
}

const bytes = (v: unknown) => new TextEncoder().encode(JSON.stringify(v)).length;

/**
 * Keeps a message's annotations within ANNOTATIONS_BUDGET bytes of JSON: when they are over, drops the
 * location fields in this order (errors, locator, page, location, report) from every note until they
 * fit. Null when even the plain notes are over.
 */
export function fitAnnotations<T extends object>(list: T[], budget: number = ANNOTATIONS_BUDGET): T[] | null {
  let out = list;
  for (const key of ["errors", "locator", "page", "location", "report"] as const) {
    if (bytes(out) <= budget) return out;
    out = out.map((a) => { const rest = { ...a } as Record<string, unknown>; delete rest[key]; return rest as T; });
  }
  return bytes(out) <= budget ? out : null;
}
