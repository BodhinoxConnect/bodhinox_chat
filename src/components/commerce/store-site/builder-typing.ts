/**
 * Typing straight on the canvas: which field of a section a piece of text on the page is, and the short editing session on it.
 * The shop's own components stay as they are; the field is found by its words. Always plain text, saved through the same
 * rules as the settings panel.
 */
import { SECTION_SPECS, type FieldValues, type ShopSection } from "@/lib/commerce/shop-sections";

export interface TypingField { section: string; item?: number; key: string; max: number; lines: boolean; /** Nothing written yet: the words are the preview's own. */ empty: boolean }

/** The field an element shows, when it holds one piece of text and nothing else. */
export function typingFieldAt(el: Element, section: ShopSection | undefined, item: number | undefined, sample: (key: string) => string | null): TypingField | null {
  if (!section || el.childNodes.length !== 1 || el.firstChild?.nodeType !== Node.TEXT_NODE) return null;
  const words = el.textContent ?? "";
  const spec = SECTION_SPECS[section.type];
  const find = (fields: typeof spec.fields, values: FieldValues, at?: number): TypingField | null => {
    for (const empty of [false, true]) {
      for (const f of fields) {
        if (f.kind !== "line" && f.kind !== "text") continue;
        const value = values[f.key] ?? null;
        if (empty ? value === null && sample(f.key) === words : value === words) return { section: section.id, item: at, key: f.key, max: f.max, lines: f.kind === "text", empty };
      }
    }
    return null;
  };
  return (item !== undefined && section.items[item] && spec.items ? find(spec.items.fields, section.items[item], item) : null) ?? find(spec.fields, section.settings);
}

/** The section with one field changed. */
export function withTyped(section: ShopSection, field: TypingField, value: string | null): Partial<ShopSection> {
  return field.item === undefined
    ? { settings: { ...section.settings, [field.key]: value } }
    : { items: section.items.map((item, i) => (i === field.item ? { ...item, [field.key]: value } : item)) };
}

/** Let the person type in `el`. `done` gets the new words, or is not called when nothing changed or Escape was pressed. */
export function startTyping(el: HTMLElement, field: TypingField, point: { x: number; y: number }, done: (value: string | null) => void): void {
  if (el.isContentEditable) return;
  const before = el.textContent ?? "";
  el.setAttribute("contenteditable", "plaintext-only");
  if (!el.isContentEditable) { el.removeAttribute("contenteditable"); return; }
  el.style.outline = "none";
  el.style.cursor = "text";
  el.focus({ preventScroll: true });
  const range = field.empty ? null : document.caretRangeFromPoint?.(point.x, point.y);
  const selected = getSelection();
  if (range && el.contains(range.startContainer)) { selected?.removeAllRanges(); selected?.addRange(range); } else selected?.selectAllChildren(el);

  const read = () => {
    const copy = el.cloneNode(true) as HTMLElement;
    copy.querySelectorAll("br").forEach((br) => br.replaceWith("\n"));
    const words = (copy.textContent ?? "").replace(/ /g, " ");
    return (field.lines ? words : words.replace(/\s+/g, " ")).trim().slice(0, field.max).trim();
  };
  let over = false;
  const finish = (keep: boolean) => {
    if (over) return;
    over = true;
    const words = read();
    el.removeEventListener("keydown", onKey);
    el.removeEventListener("beforeinput", onInput);
    el.removeEventListener("blur", onBlur);
    el.removeAttribute("contenteditable");
    el.style.outline = "";
    el.style.cursor = "";
    // React draws this text: put its own words back before the draft changes them.
    el.textContent = before;
    if (keep && words !== before.trim()) done(words || null);
  };
  const onBlur = () => finish(true);
  const onInput = (e: InputEvent) => {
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
  el.addEventListener("blur", onBlur);
}
