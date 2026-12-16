/**
 * Typing straight on the canvas: which field of a section a piece of text on the page is, and the short editing session on it.
 * The shop's own components stay as they are; the field is found by the name on its element (`data-field`, or `data-rich` for a marked
 * text), else by its words. Saved through the same rules as the settings panel.
 */
import { cutRich } from "@/lib/commerce/shop-rich-text";
import { partFields, type FieldValues, type ShopField, type ShopSection } from "@/lib/commerce/shop-sections";
import { drawRich, pastePlain, readRich } from "./builder-rich";

export interface TypingField {
  section: string; item?: number; key: string; max: number; lines: boolean;
  /** Bold, links and lists may be used in it. */
  rich?: boolean;
  /** Nothing written yet: the words are the preview's own. */
  empty: boolean;
}
type Found = { el: HTMLElement; field: TypingField };

/** The field the words under the pointer belong to, and the element that holds them. */
export function typingFieldAt(target: Element, section: ShopSection | undefined, item: number | undefined, sample: (key: string) => string | null): Found | null {
  if (!section) return null;
  const parts: { at?: number; values: FieldValues }[] = [...(item !== undefined && section.items[item] ? [{ at: item, values: section.items[item] }] : []), { values: section.settings }];
  const found = (el: HTMLElement, at: number | undefined, f: ShopField, empty: boolean): Found | null => (f.kind === "line" || f.kind === "text"
    ? { el, field: { section: section.id, item: at, key: f.key, max: f.max, lines: f.kind === "text", rich: f.kind === "text" && f.rich, empty } } : null);

  const named = target.closest<HTMLElement>("[data-field], [data-rich]");
  if (named) {
    const key = named.dataset.rich ?? named.dataset.field;
    for (const { at, values } of parts) {
      const f = partFields(section, at).find((field) => field.key === key);
      if (f) return found(named, at, f, !values[f.key]);
    }
  }
  if (target.childNodes.length !== 1 || target.firstChild?.nodeType !== Node.TEXT_NODE) return null;
  const words = target.textContent ?? "";
  for (const { at, values } of parts) {
    for (const empty of [false, true]) {
      for (const f of partFields(section, at)) {
        const value = values[f.key] ?? null;
        const match = empty ? value === null && sample(f.key) === words : value === words;
        const hit = match && found(target as HTMLElement, at, f, empty);
        if (hit) return hit;
      }
    }
  }
  return null;
}

/** The section with one field changed. */
export function withTyped(section: ShopSection, field: Pick<TypingField, "item" | "key">, value: string | null): Partial<ShopSection> {
  return field.item === undefined
    ? { settings: { ...section.settings, [field.key]: value } }
    : { items: section.items.map((item, i) => (i === field.item ? { ...item, [field.key]: value } : item)) };
}

/** The text tools, and a list or menu they opened. */
const TOOLS = "[data-rich-tools], [role=listbox], [role=menu]";

/**
 * Let the person type in `el`. `value` is the field's saved text. `end` is always called once: with the new words, or with undefined
 * when nothing changed or Escape was pressed.
 */
export function startTyping({ el, field }: Found, value: string | null, point: { x: number; y: number }, end: (value: string | null | undefined) => void): boolean {
  if (el.isContentEditable) return false;
  // React draws these words: they are set aside while typing and put back before the draft changes them.
  const own = [...el.childNodes];
  const range = field.empty || field.rich ? null : document.caretRangeFromPoint?.(point.x, point.y);
  el.setAttribute("contenteditable", field.rich ? "true" : "plaintext-only");
  if (!el.isContentEditable) { el.removeAttribute("contenteditable"); return false; }
  const words = el.textContent ?? "";
  if (field.rich) { drawRich(el, value ?? words); document.execCommand("defaultParagraphSeparator", false, "p"); }
  else el.replaceChildren(document.createTextNode(words));
  const before = field.rich ? readRich(el) : words.trim();
  el.style.outline = "none";
  el.style.cursor = "text";
  el.focus({ preventScroll: true });
  const selected = getSelection();
  if (field.empty) selected?.selectAllChildren(el);
  else {
    // The text was drawn again, so the place that was clicked is looked up again.
    const at = document.caretRangeFromPoint?.(point.x, point.y) ?? range;
    if (at && el.contains(at.startContainer)) { selected?.removeAllRanges(); selected?.addRange(at); } else { selected?.selectAllChildren(el); selected?.collapseToEnd(); }
  }

  const read = () => {
    if (field.rich) return cutRich(readRich(el), field.max);
    const copy = el.cloneNode(true) as HTMLElement;
    copy.querySelectorAll("br").forEach((br) => br.replaceWith("\n"));
    const text = (copy.textContent ?? "").replace(/ /g, " ");
    return (field.lines ? text : text.replace(/\s+/g, " ")).trim().slice(0, field.max).trim();
  };
  let over = false;
  const finish = (keep: boolean) => {
    if (over) return;
    over = true;
    const next = read();
    el.removeEventListener("keydown", onKey);
    el.removeEventListener("beforeinput", onInput);
    el.removeEventListener("focusout", onBlur);
    el.removeEventListener("paste", pastePlain);
    document.removeEventListener("pointerdown", onAway, true);
    document.removeEventListener("visibilitychange", onHide, true);
    window.removeEventListener("pagehide", onGone, true);
    el.removeAttribute("contenteditable");
    el.style.outline = "";
    el.style.cursor = "";
    el.replaceChildren(...own);
    end(keep && next !== before ? next || null : undefined);
  };
  const onAway = (e: Event) => { if (e.target instanceof Element && !el.contains(e.target) && !e.target.closest(TOOLS)) finish(true); };
  // The tab goes to the back or closes: the words go into the draft before it is kept (builder-context.tsx listens after this).
  const onGone = () => finish(true);
  const onHide = () => { if (document.visibilityState === "hidden") finish(true); };
  const onBlur = (e: FocusEvent) => { if (!field.rich || !(e.relatedTarget === null || (e.relatedTarget instanceof Element && e.relatedTarget.closest(TOOLS)))) finish(true); };
  const onInput = (e: InputEvent) => {
    if (e.inputType === "insertFromDrop") { e.preventDefault(); return; }
    if (e.inputType.startsWith("insert") && !e.isComposing && getSelection()?.isCollapsed && (el.textContent ?? "").length >= field.max) e.preventDefault();
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.isComposing) return;
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); finish(false); return; }
    if (e.key === "Enter" && (!field.lines || e.ctrlKey || e.metaKey)) { e.preventDefault(); finish(true); return; }
    // Saving works while typing: the words go into the draft first.
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") { finish(true); return; }
    e.stopPropagation();
  };
  el.addEventListener("keydown", onKey);
  el.addEventListener("beforeinput", onInput);
  el.addEventListener("focusout", onBlur);
  el.addEventListener("paste", pastePlain);
  document.addEventListener("pointerdown", onAway, true);
  document.addEventListener("visibilitychange", onHide, true);
  window.addEventListener("pagehide", onGone, true);
  return true;
}
