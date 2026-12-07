// Khaga Support page notes: what a note says about the element it is pinned to, and the plain-text
// report built from the member's saved notes (plan §4, R3).
//
// An element is described as { tag, role, label }. The label comes only from aria-label, title or
// a heading's text, and only when nothing above the element is marked data-support-redact. Text is
// never read inside customer-content regions (data-support-redact, lists, rows, grids, tables, logs,
// conversation items), so contact names, message previews and order details stay out of notes.
// Notes are saved on the server as the member's private drafts (support-api.ts), never in the browser.

import { SUPPORT_LIMITS, type SupportElement, type SupportRect, type SupportViewport } from "@/lib/support/support-input";

/** Marks a customer-content region: no label, no text and a grey box in screenshots. */
export const REDACT_ATTR = "data-support-redact";

const TEXT_FREE_ROLES = new Set(["row", "listitem", "grid", "table", "log", "gridcell", "cell", "rowgroup"]);
const TEXT_FREE_TAGS = new Set(["LI", "TR", "TD", "TBODY"]);

/** The parts of an element these helpers read; real DOM elements have them all. */
type El = Pick<Element, "tagName" | "getAttribute" | "textContent"> & { parentElement: El | null };

/** This element or one above it is marked data-support-redact. */
export function isRedacted(el: El): boolean {
  for (let node: El | null = el; node; node = node.parentElement) {
    if (node.getAttribute(REDACT_ATTR) !== null) return true;
  }
  return false;
}

/** Text may not be read here: a redacted region, or inside a list, row, grid, table, log or conversation item. */
export function isTextFree(el: El): boolean {
  for (let node: El | null = el; node; node = node.parentElement) {
    if (node.getAttribute(REDACT_ATTR) !== null || TEXT_FREE_TAGS.has(node.tagName)) return true;
    const role = node.getAttribute("role");
    if (role && TEXT_FREE_ROLES.has(role.trim().toLowerCase())) return true;
    if (node.getAttribute("data-slot") === "conversation-item") return true;
  }
  return false;
}

function oneLine(text: string, max: number): string | null {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return null;
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
}

const HEADING = /^H[1-6]$/;

/** { tag, role, label } of an element: never a row's, a message's or a contact's text. */
export function describeElement(el: El): SupportElement {
  const rawTag = el.tagName.toLowerCase();
  const tag = /^[a-z][a-z0-9-]{0,29}$/.test(rawTag) ? rawTag : "element";
  const rawRole = (el.getAttribute("role") ?? "").trim().toLowerCase().split(/\s+/)[0];
  const role = rawRole && /^[a-z][a-z-]{0,39}$/.test(rawRole) ? rawRole : null;
  if (isRedacted(el)) return { tag, role, label: null };
  const max = SUPPORT_LIMITS.annotationLabel;
  const named = el.getAttribute("aria-label") || el.getAttribute("title");
  if (named) return { tag, role, label: oneLine(named, max) };
  const heading = HEADING.test(el.tagName) || role === "heading";
  const label = heading && !isTextFree(el) ? oneLine(el.textContent ?? "", max) : null;
  return { tag, role, label };
}

/** The monospace chip for a note's element: `<button/>` (the safe label is shown beside it). */
export function elementChip(e: SupportElement): string {
  return `<${e.tag}/>`;
}

/** A CSS path that finds the element again on this page while the page keeps its shape. */
export function selectorFor(el: Element): string {
  const parts: string[] = [];
  let node: Element | null = el;
  while (node && node !== document.body && parts.length < 12) {
    // Only plain ids; anything that could carry data (uuids, emails) falls back to the position.
    if (node.id && /^[A-Za-z][\w-]{0,40}$/.test(node.id) && !/\d{4,}/.test(node.id)) {
      parts.unshift(`#${node.id}`);
      break;
    }
    const parent: Element | null = node.parentElement;
    const tag = node.tagName.toLowerCase();
    if (!parent) { parts.unshift(tag); break; }
    const same = Array.from(parent.children).filter((c) => c.tagName === node!.tagName);
    parts.unshift(same.length > 1 ? `${tag}:nth-of-type(${same.indexOf(node) + 1})` : tag);
    node = parent;
  }
  if (node === document.body) parts.unshift("body");
  return parts.join(" > ").slice(0, SUPPORT_LIMITS.annotationSelector);
}

export function findElement(selector: string): Element | null {
  try { return document.querySelector(selector); } catch { return null; }
}

/** The page path a note is saved with: never a query string or a hash (they can carry ids or tokens). */
export function notePath(pathname: string): string {
  return (pathname.split(/[?#]/)[0] || "/").slice(0, SUPPORT_LIMITS.annotationPath);
}

export function rectOf(el: Element): SupportRect {
  const r = el.getBoundingClientRect();
  return { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) };
}

export function viewportNow(): SupportViewport {
  return { width: Math.max(1, Math.round(window.innerWidth)), height: Math.max(1, Math.round(window.innerHeight)) };
}

/** A saved page note as the report reads it. */
export interface ReportNote { path: string; element: SupportElement; note: string; selector: string; details?: { location?: { crumbs: string[] } } }

/** The plain-text report a member can copy: page, element and note for each saved note. */
export function buildReport(list: readonly ReportNote[], heading: string,
  env: { now: Date; width: number; height: number } = { now: new Date(), width: window.innerWidth, height: window.innerHeight }): string {
  const lines = [heading, `${env.now.toISOString()} · ${env.width}×${env.height}`, ""];
  list.forEach((a, i) => {
    lines.push(`${i + 1}. ${a.path} — ${elementChip(a.element)}${a.element.label ? ` “${a.element.label}”` : ""}`);
    const crumbs = a.details?.location?.crumbs ?? [];
    if (crumbs.length) lines.push(`   ${crumbs.join(" › ")}`);
    lines.push(`   ${a.note.replace(/\n/g, "\n   ")}`);
    lines.push(`   (${a.selector})`);
    lines.push("");
  });
  return lines.join("\n");
}
