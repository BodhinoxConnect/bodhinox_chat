// Khaga Support page notes: where on the page a note is (support-link/v1 annotation location).
// Built in the browser when the member pins an element:
//   location  the nearest data-support-area marker (src/lib/support/areas.ts gives its crumbs and source
//             files), the route pattern, allowlisted query keys, the open dialog's title and the active tab.
//   locator   the element's data-testid, its CSS path from the area marker, its role and safe name.
//   page      build, theme, locale, device class and the member's role.
// Crumbs read "Bodhinox Connect › module › area crumbs › dialog › tab › element". Without a marker,
// the nearest safe heading stands in for the area. Text is never read inside redacted or text-free
// regions (isRedacted / isTextFree), so customer content stays out; every value is shortened to its
// limit here because the server and the support app drop a value that is too long.

import {
  AREA_RE, clip, LOCATION_LIMITS, looksPersonal, plainQueryValue, QUERY_KEYS, routePattern,
  type AnnotationLocation, type AnnotationLocator, type AnnotationPage,
} from "@/lib/support/annotation-location";
import { moduleOfRoute, SUPPORT_AREAS } from "@/lib/support/areas";
import type { SupportElement } from "@/lib/support/support-input";
import { describeElement, isRedacted, isTextFree } from "./annotation-meta";

export const AREA_ATTR = "data-support-area";
const APP = "Bodhinox Connect";
// Khaga Support's own layers are never part of a location.
const OWN = "[data-khaga-support]";

/** The build this page was served from (NEXT_PUBLIC_BUILD_SHA, set at build time), or null. */
export const BUILD_SHA: string | null = /^[0-9a-f]{7,40}$/i.test(process.env.NEXT_PUBLIC_BUILD_SHA ?? "")
  ? (process.env.NEXT_PUBLIC_BUILD_SHA as string).toLowerCase() : null;

const safe = (v: string | null | undefined, max: number): string | null => {
  const s = clip(v, max);
  return s && !looksPersonal(s) ? s : null;
};

/** How a crumb names the element: `"Add tag" button`, or its role or tag. */
export function elementCrumb(e: SupportElement): string {
  const kind = e.role ?? (e.tag === "a" ? "link" : e.tag);
  const label = e.label ? safe(e.label, LOCATION_LIMITS.crumb - kind.length - 3) : null;
  return label ? `"${label}" ${kind}` : kind;
}

/** The marked areas around an element, nearest first (only ids the registry knows). */
function areasAround(el: Element): Element[] {
  const out: Element[] = [];
  for (let node: Element | null = el.closest(`[${AREA_ATTR}]`); node; node = node.parentElement?.closest(`[${AREA_ATTR}]`) ?? null) {
    const id = node.getAttribute(AREA_ATTR) ?? "";
    if (AREA_RE.test(id) && SUPPORT_AREAS[id]) out.push(node);
  }
  return out;
}

/** The text of a heading-like element when it may be read, or null. */
function readable(el: Element | null | undefined, max: number): string | null {
  if (!el || el.closest(OWN) || isRedacted(el) || isTextFree(el)) return null;
  return safe(el.getAttribute("aria-label") || el.textContent, max);
}

const HEADINGS = ":scope > :is(h1,h2,h3,[role=heading]), :scope > :is(header,div) > :is(h1,h2,h3,[role=heading])";

/** The nearest heading above the element that may be read (the fallback when no area is marked). */
export function nearestHeading(el: Element): string | null {
  for (let node: Element | null = el.parentElement; node && node !== document.body; node = node.parentElement) {
    if (node.matches(OWN)) return null;
    const found = readable(node.querySelector(HEADINGS), LOCATION_LIMITS.crumb);
    if (found) return found;
  }
  return null;
}

/** The dialog or sheet the element is in, titled when its title may be read. */
export function dialogTitle(el: Element): string | null {
  const dialog = el.closest("[role=dialog], [role=alertdialog], dialog[open]");
  if (!dialog || dialog.closest(OWN) || isRedacted(dialog)) return null;
  const labelled = dialog.getAttribute("aria-labelledby")?.split(/\s+/)[0];
  const title = (labelled && document.getElementById(labelled)) || dialog.querySelector("h1, h2, h3, [role=heading]");
  return readable(title, LOCATION_LIMITS.dialog) ?? safe(dialog.getAttribute("aria-label"), LOCATION_LIMITS.dialog);
}

/** The selected tab: the one labelling the element's tab panel, else the selected tab inside its area. */
export function activeTab(el: Element, area: Element | null): string | null {
  const panel = el.closest("[role=tabpanel]");
  const byPanel = panel?.getAttribute("aria-labelledby");
  const fromPanel = byPanel ? document.getElementById(byPanel.split(/\s+/)[0]) : null;
  const tab = fromPanel ?? (area ? Array.from(area.querySelectorAll('[role=tab][aria-selected="true"]')).find((t) => !t.closest(OWN)) : null) ?? null;
  return readable(tab, LOCATION_LIMITS.tab);
}

/** A CSS path from the area marker down to the element (tag:nth-of-type), or null outside an area. */
export function areaPath(el: Element, area: Element | null): string | null {
  if (!area) return null;
  const parts: string[] = [];
  for (let node: Element | null = el; node && node !== area; node = node.parentElement) {
    const parent: Element | null = node.parentElement;
    if (!parent) return null;
    const tag = node.tagName.toLowerCase();
    if (!/^[a-z][a-z0-9-]*$/.test(tag)) return null;
    const same = Array.from(parent.children).filter((c) => c.tagName === node!.tagName);
    parts.unshift(same.length > 1 ? `${tag}:nth-of-type(${same.indexOf(node) + 1})` : tag);
  }
  const path = [`[${AREA_ATTR}="${area.getAttribute(AREA_ATTR)}"]`, ...parts].join(" > ");
  return path.length <= LOCATION_LIMITS.areaPath ? path : null;
}

const TESTID = /^[A-Za-z0-9_.:-]{1,80}$/;
/** The element's data-testid or the nearest one above it inside its area; never one that carries an id. */
export function testIdOf(el: Element, area: Element | null): string | null {
  for (let node: Element | null = el; node; node = node.parentElement) {
    const id = node.getAttribute("data-testid");
    if (id && TESTID.test(id) && !/\d{4,}/.test(id) && !looksPersonal(id)) return id;
    if (node === area) break;
  }
  return null;
}

/** Allowlisted query keys whose values are not ids, emails or phone numbers. */
export function safeQuery(search: string): Record<string, string> {
  const params = new URLSearchParams(search);
  const out: Record<string, string> = {};
  for (const key of QUERY_KEYS) {
    if (Object.keys(out).length >= LOCATION_LIMITS.queryKeys) break;
    const v = params.get(key);
    const value = v === null ? null : safe(v, LOCATION_LIMITS.queryValue);
    if (value && v!.length <= LOCATION_LIMITS.queryValue && plainQueryValue(value)) out[key] = value;
  }
  return out;
}

export interface CapturedLocation { location: AnnotationLocation; locator: AnnotationLocator }

/** Where an element is: location (crumbs, area, files, route, query, dialog, tab) and locator. */
export function captureLocation(el: Element, url: { pathname: string; search: string } = window.location): CapturedLocation {
  const areas = areasAround(el);
  const area = areas[0] ?? null;
  const id = area?.getAttribute(AREA_ATTR) ?? null;
  const entry = id ? SUPPORT_AREAS[id] : null;
  const element = describeElement(el);
  const dialog = dialogTitle(el);
  const tab = activeTab(el, area);
  const section = moduleOfRoute(url.pathname);
  const middle = entry ? [...entry.crumbs] : [nearestHeading(el)].filter((c): c is string => !!c);
  const tail = [dialog, tab].filter((c): c is string => !!c && !middle.includes(c));
  let crumbs = [APP, ...(section ? [section] : []), ...middle, ...tail, elementCrumb(element)]
    .map((c) => clip(c, LOCATION_LIMITS.crumb)).filter((c): c is string => !!c);
  // At most 8: keep the app, the module and the element; drop from the middle.
  while (crumbs.length > LOCATION_LIMITS.crumbs) crumbs = [...crumbs.slice(0, 2), ...crumbs.slice(3)];
  // Files: the nearest area's first, then its parents', at most 5.
  const files = [...new Set(areas.flatMap((a) => SUPPORT_AREAS[a.getAttribute(AREA_ATTR)!]!.files))].slice(0, LOCATION_LIMITS.files);
  return {
    location: {
      area: id, crumbs, files, route: routePattern(url.pathname.slice(0, 400)), query: safeQuery(url.search), tab, dialog,
    },
    locator: { testid: testIdOf(el, area), areaPath: areaPath(el, area), role: element.role, name: element.label ? safe(element.label, LOCATION_LIMITS.name) : null },
  };
}

/** The page's state: build, theme, locale, device class and the member's role. */
export function pageNow(role: string | null): AnnotationPage {
  const width = window.innerWidth;
  const lang = document.documentElement.lang;
  return {
    build: BUILD_SHA,
    theme: document.documentElement.classList.contains("dark") ? "dark" : "light",
    locale: /^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8})*$/.test(lang) && lang.length <= LOCATION_LIMITS.locale ? lang : null,
    device: width < 768 ? "phone" : width < 1024 ? "tablet" : "desktop",
    role: role && /^[a-z][a-z_-]*$/i.test(role) && role.length <= LOCATION_LIMITS.pageRole ? role : null,
  };
}
