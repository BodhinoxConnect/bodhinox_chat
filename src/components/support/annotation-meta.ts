// Khaga Support annotations: a note pinned to one element of one page, kept in this
// browser for the signed-in member, and the plain-text report built from them.
//
// An element is described by its control name (aria-label, title, or the text of a
// button, link, heading or label) and never by the text of other elements, so chat
// messages, contact details and other customer content stay out of the report.

import { SUPPORT_LIMITS, type SupportAnnotation } from "@/lib/support/support-input";

export type Annotation = {
  id: string;
  path: string;
  selector: string;
  element: string;
  note: string;
  createdAt: string;
};

export const MAX_ANNOTATIONS = 30;

export function storageKey(accountId: string, userId: string) {
  return `bodhinox:khaga-support:${accountId}:${userId}`;
}

export function loadAnnotations(key: string): Annotation[] {
  try {
    const raw = window.localStorage.getItem(key);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (a): a is Annotation =>
        !!a && typeof a === "object" && typeof a.id === "string" && typeof a.path === "string" &&
        typeof a.selector === "string" && typeof a.element === "string" && typeof a.note === "string" &&
        typeof a.createdAt === "string"
    ).slice(0, MAX_ANNOTATIONS);
  } catch {
    return [];
  }
}

export function saveAnnotations(key: string, list: Annotation[]) {
  try { window.localStorage.setItem(key, JSON.stringify(list.slice(0, MAX_ANNOTATIONS))); } catch { /* storage blocked */ }
}

const NAMED_TEXT = new Set(["BUTTON", "A", "LABEL", "H1", "H2", "H3", "H4", "H5", "H6", "TH", "LEGEND", "SUMMARY"]);
const NAMED_ROLES = new Set(["button", "tab", "menuitem", "option", "link", "heading", "switch", "checkbox", "radio"]);

function clip(text: string, max = 60) {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

/** A short, content-free name for an element: "Button “Send”", "Text field “Search”". */
export function describeElement(el: Element): string {
  const tag = el.tagName;
  const role = el.getAttribute("role") ?? "";
  const kind =
    role ? role :
    tag === "BUTTON" ? "button" :
    tag === "A" ? "link" :
    tag === "INPUT" || tag === "TEXTAREA" ? "text field" :
    tag === "SELECT" ? "select" :
    tag === "IMG" ? "image" :
    /^H[1-6]$/.test(tag) ? "heading" :
    el.getAttribute("data-slot")?.replace(/-/g, " ") || tag.toLowerCase();
  const name =
    el.getAttribute("aria-label") ||
    el.getAttribute("title") ||
    (tag === "INPUT" || tag === "TEXTAREA" ? el.getAttribute("placeholder") : null) ||
    (tag === "IMG" ? el.getAttribute("alt") : null) ||
    (NAMED_TEXT.has(tag) || NAMED_ROLES.has(role) ? el.textContent : null) ||
    "";
  const short = clip(name);
  return short ? `${kind} “${short}”` : kind;
}

/** A CSS path that finds the element again on this page, while the page keeps its shape. */
export function selectorFor(el: Element): string {
  const parts: string[] = [];
  let node: Element | null = el;
  while (node && node !== document.body && parts.length < 12) {
    if (node.id && /^[A-Za-z][\w-]*$/.test(node.id)) {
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
  return parts.join(" > ");
}

export function findElement(selector: string): Element | null {
  try { return document.querySelector(selector); } catch { return null; }
}

/** The report a member sends to support: page, element and note for each annotation. */
export function buildReport(list: Annotation[], heading: string,
  env: { now: Date; width: number; height: number; userAgent: string } = { now: new Date(), width: window.innerWidth, height: window.innerHeight, userAgent: navigator.userAgent }): string {
  const lines = [heading, `${env.now.toISOString()} · ${env.width}×${env.height} · ${env.userAgent}`, ""];
  list.forEach((a, i) => {
    lines.push(`${i + 1}. ${a.path} — ${a.element}`);
    lines.push(`   ${a.note.replace(/\n/g, "\n   ")}`);
    lines.push(`   (${a.selector})`);
    lines.push("");
  });
  return lines.join("\n");
}

/** The annotations as attached to a support message: path, control name, note and CSS path only. */
export function toSupportAnnotations(list: readonly Annotation[]): SupportAnnotation[] {
  const L = SUPPORT_LIMITS;
  return list.slice(0, Math.min(MAX_ANNOTATIONS, L.annotations)).map((a) => ({
    path: a.path.split(/[?#]/)[0].slice(0, L.annotationPath),
    element: a.element.replace(/\s+/g, " ").trim().slice(0, L.annotationElement),
    note: a.note.trim().slice(0, L.annotationNote),
    selector: a.selector.replace(/\s+/g, " ").trim().slice(0, L.annotationSelector),
  }));
}
