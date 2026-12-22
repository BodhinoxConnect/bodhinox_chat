"use client";

/**
 * Writing with bold, italic, links and lists: one small row of tools, used in the settings panel and right on the page. The browser
 * edits the words; what is kept is the marked text of shop-rich-text.ts, read back from a fixed set of elements, so nothing else that
 * is pasted or dropped can get in.
 */
import { useEffect, useRef, useState, type RefObject } from "react";
import { useTranslations } from "next-intl";
import { Bold, Italic, Link2, List, ListOrdered } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cutRich, parseRichText, writeRichText, type RichBlock, type RichPiece } from "@/lib/commerce/shop-rich-text";
import { parseLink } from "@/lib/commerce/shop-sections";
import { useBuilder } from "./builder-context";
import { LinkInput } from "./builder-fields";

/** Put a marked text into an element being edited. */
export function drawRich(el: HTMLElement, text: string): void {
  const make = (tag: string, children: Node[]) => { const node = document.createElement(tag); node.append(...children); return node; };
  const piece = (p: RichPiece): Node => {
    let node: Node = document.createTextNode(p.text);
    if (p.italic) node = make("em", [node]);
    if (p.bold) node = make("strong", [node]);
    if (p.link) { const a = make("a", [node]); a.setAttribute("href", p.link); node = a; }
    return node;
  };
  el.replaceChildren(...parseRichText(text).map(({ kind, lines, start }) => {
    if (kind === "p") return make("p", lines.flatMap((line, i) => [...(i ? [document.createElement("br")] : []), ...line.map(piece)]));
    const list = make(kind, lines.map((line) => make("li", line.map(piece))));
    if (start) list.setAttribute("start", String(start));
    return list;
  }));
}

/** The marked text of an edited element. Anything but paragraphs, lists, bold, italic and links is read as its words. */
export function readRich(el: HTMLElement): string {
  const blocks: RichBlock[] = [];
  let open: RichBlock | null = null;
  const close = () => { open = null; };
  const add = (piece: RichPiece) => {
    if (!open) { open = { kind: "p", lines: [[]] }; blocks.push(open); }
    open.lines[open.lines.length - 1].push(piece);
  };
  const walk = (node: Node, look: Omit<RichPiece, "text">) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = (node.textContent ?? "").replace(/[\s ]+/g, " ");
      if (text) add({ ...look, text });
      return;
    }
    if (!(node instanceof HTMLElement)) return;
    const tag = node.tagName;
    const inside = (next = look) => node.childNodes.forEach((child) => walk(child, next));
    if (tag === "BR") { if (open?.kind === "p") open.lines.push([]); return; }
    if (tag === "UL" || tag === "OL") {
      const list: RichBlock = { kind: tag === "UL" ? "ul" : "ol", lines: [], ...(node instanceof HTMLOListElement && node.start > 1 && { start: node.start }) };
      blocks.push(list);
      for (const item of node.querySelectorAll("li")) { open = list; list.lines.push([]); item.childNodes.forEach((child) => { if (!(child instanceof HTMLElement && /^[UO]L$/.test(child.tagName))) walk(child, look); }); }
      close();
      return;
    }
    if (/^(P|DIV|H[1-6]|BLOCKQUOTE)$/.test(tag)) {
      // A paragraph inside a list item is just its words.
      const inList = open?.kind === "ul" || open?.kind === "ol";
      if (!inList) close();
      inside();
      if (!inList) close();
      return;
    }
    if (tag === "B" || tag === "STRONG") return inside({ ...look, bold: true });
    if (tag === "I" || tag === "EM") return inside({ ...look, italic: true });
    if (tag === "A" && node.getAttribute("href")) return inside({ ...look, link: node.getAttribute("href")! });
    inside();
  };
  el.childNodes.forEach((child) => walk(child, {}));
  const words = (line: RichPiece[]) => line.some((p) => p.text.trim());
  return writeRichText(blocks.map((b) => ({ ...b, lines: b.lines.filter(words) })).filter((b) => b.lines.length));
}

/** Only words may come in from outside, whatever was copied. */
export function pastePlain(e: ClipboardEvent | React.ClipboardEvent): void {
  e.preventDefault();
  document.execCommand("insertText", false, e.clipboardData?.getData("text/plain") ?? "");
}

const linkAt = (root: HTMLElement): HTMLAnchorElement | null => {
  const node = getSelection()?.anchorNode;
  const a = (node instanceof Element ? node : node?.parentElement)?.closest("a");
  return a && root.contains(a) ? a : null;
};

/**
 * Bold, italic, lists and links for the element being typed in. `data-rich-tools` keeps the typing open while they are used.
 * `plainLink`: outside the builder, where the pages of the draft are not at hand to choose from.
 */
export function RichTools({ target, className, plainLink = false }: { target: RefObject<HTMLElement | null>; className?: string; plainLink?: boolean }) {
  const t = useTranslations("Commerce.storeEditor");
  const [on, setOn] = useState<Record<string, boolean>>({});
  const [link, setLink] = useState<{ value: string | null; refused?: boolean } | null>(null);
  const range = useRef<Range | null>(null);

  useEffect(() => {
    const read = () => {
      const el = target.current;
      const selection = getSelection();
      if (!el?.isContentEditable || !selection?.anchorNode || !el.contains(selection.anchorNode)) return;
      range.current = selection.rangeCount ? selection.getRangeAt(0).cloneRange() : null;
      setOn({ bold: document.queryCommandState("bold"), italic: document.queryCommandState("italic"), ul: document.queryCommandState("insertUnorderedList"), ol: document.queryCommandState("insertOrderedList"), link: !!linkAt(el) });
    };
    document.addEventListener("selectionchange", read);
    return () => document.removeEventListener("selectionchange", read);
  }, [target]);

  /** Back to the words, with what was selected before a tool took the focus. */
  const resume = () => {
    const el = target.current;
    const selection = getSelection();
    if (!el || !selection) return null;
    el.focus({ preventScroll: true });
    if (range.current && el.contains(range.current.startContainer)) { selection.removeAllRanges(); selection.addRange(range.current); }
    return selection;
  };
  const run = (command: string, value?: string) => {
    if (!resume()) return;
    document.execCommand("styleWithCSS", false, "false");
    document.execCommand(command, false, value);
  };
  const applyLink = () => {
    let href: string | null;
    // An address the shop would not open is said here, not left as marks in the words.
    try { href = parseLink(link?.value, "link"); } catch { setLink({ value: link!.value, refused: true }); return; }
    const el = target.current;
    const selection = el && resume();
    if (!selection) return;
    const current = linkAt(el);
    if (current) selection.selectAllChildren(current);
    else if (selection.isCollapsed) { selection.modify("move", "backward", "word"); selection.modify("extend", "forward", "word"); }
    document.execCommand(href ? "createLink" : "unlink", false, href ?? undefined);
    setLink(null);
  };

  const act = (id: string, command?: string) => {
    if (command) run(command);
    else if (id === "link") setLink(link ? null : { value: (target.current && linkAt(target.current)?.getAttribute("href")) ?? null });
  };
  const tools = [
    { id: "bold", icon: Bold, label: t("bold"), command: "bold" },
    { id: "italic", icon: Italic, label: t("italic"), command: "italic" },
    { id: "ul", icon: List, label: t("bulletList"), command: "insertUnorderedList" },
    { id: "ol", icon: ListOrdered, label: t("numberList"), command: "insertOrderedList" },
    { id: "link", icon: Link2, label: t("fields.link") },
  ];
  return (
    <div data-rich-tools className={className}>
      <div role="toolbar" aria-label={t("textTools")} className="flex gap-0.5">
        {tools.map(({ id, icon: Icon, label, command }) => (
          // The button does not take the focus, so the selected words stay selected.
          <button key={id} type="button" aria-label={label} title={label} aria-pressed={!!on[id] || (id === "link" && !!link)} onMouseDown={(e) => e.preventDefault()} onClick={() => act(id, command)}
            className={cn("grid size-7 place-items-center rounded-md outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:size-11", (on[id] || (id === "link" && link)) && "bg-primary-soft text-primary")}>
            <Icon className="size-4" aria-hidden />
          </button>
        ))}
      </div>
      {link && (
        <div className={cn("mt-1.5 min-w-52 border-t border-border px-1 pb-1 pt-2", plainLink ? "flex flex-wrap items-center gap-1.5" : "space-y-1.5")}>
          {plainLink ? (
            <Input className="min-w-0 flex-1" aria-label={t("fields.link")} type="url" inputMode="url" placeholder="https://" value={link.value ?? ""} autoFocus onChange={(e) => setLink({ value: e.target.value || null })}
              onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); applyLink(); } }} />
          ) : <LinkInput id="rich-link" label={t("fields.link")} value={link.value} onChange={(value) => setLink({ value })} />}
          {link.refused && <p role="alert" className={cn("text-xs text-destructive", plainLink && "order-last w-full")}>{t("linkRefused")}</p>}
          <Button type="button" size="sm" variant="outline" className={plainLink ? "pointer-coarse:min-h-11" : "w-full"} onClick={applyLink}>{t("done")}</Button>
        </div>
      )}
    </div>
  );
}

interface RichFieldProps { id: string; label: string; value: string | null; max: number; rows?: number; onChange: (v: string | null) => void }

/** The settings panel's field for a marked text. */
export function RichInput(props: RichFieldProps) {
  const { canEdit } = useBuilder();
  return <RichField {...props} canEdit={canEdit} />;
}

/** A field for a marked text anywhere: `className` is for the part that is typed in. */
export function RichField({ id, label, value, max, rows = 4, onChange, canEdit, plainLink, className }: RichFieldProps & { canEdit: boolean; plainLink?: boolean; className?: string }) {
  const el = useRef<HTMLDivElement>(null);
  const known = useRef<string | null>(null);
  // Drawn again only when the text changed elsewhere (undo, typing on the page), so the cursor stays where it is.
  useEffect(() => {
    const text = value ?? "";
    if (!el.current || known.current === text) return;
    known.current = text;
    drawRich(el.current, text);
  }, [value]);
  // Typing stops at the limit, as in a plain field.
  useEffect(() => {
    const node = el.current;
    const stop = (e: InputEvent) => { if (e.inputType.startsWith("insert") && !e.isComposing && getSelection()?.isCollapsed && (known.current ?? "").length >= max) e.preventDefault(); };
    node?.addEventListener("beforeinput", stop);
    return () => node?.removeEventListener("beforeinput", stop);
  }, [max]);
  const read = () => {
    const full = el.current ? readRich(el.current) : "";
    const text = cutRich(full, max);
    // What does not fit leaves the field too, so it shows what is kept.
    if (el.current && text !== full) { drawRich(el.current, text); getSelection()?.selectAllChildren(el.current); getSelection()?.collapseToEnd(); }
    if (text === known.current) return;
    known.current = text;
    onChange(text || null);
  };
  return (
    <div className="rounded-lg border border-input bg-transparent transition-colors focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/50 dark:bg-input/30">
      {canEdit && <RichTools target={el} plainLink={plainLink} className="border-b border-border p-1" />}
      <div ref={el} id={id} role="textbox" aria-multiline aria-label={label} contentEditable={canEdit} suppressContentEditableWarning onInput={read} onBlur={read} onPaste={pastePlain}
        onDrop={(e) => e.preventDefault()} style={{ minHeight: `${rows * 1.45 + 1}rem` }}
        className={cn("max-h-80 overflow-y-auto px-2.5 py-2 text-base outline-none md:text-sm [&_a]:underline [&_a]:underline-offset-2 [&_ol]:list-decimal [&_ol]:ps-5 [&_strong]:font-semibold [&_ul]:list-disc [&_ul]:ps-5 [&>*+*]:mt-2", className)} />
    </div>
  );
}
