"use client";

/**
 * Adding a section: the plain section types, ready-made ones, and the owner's saved ones. A saved section can be copied as a code and
 * brought into another shop (shop-section-code.ts). Everything lands in the draft only.
 */
import { useDeferredValue, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { Download, Search, Share2, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Textarea } from "@/components/ui/textarea";
import { READY_SECTIONS, readySection, type ReadyT } from "@/lib/commerce/shop-ready-sections";
import { readSectionCode, sectionCode } from "@/lib/commerce/shop-section-code";
import { newSection, SECTION_GROUPS, type SavedSection, type SectionGroup, type ShopSection, type ShopSectionType } from "@/lib/commerce/shop-sections";
import { useBuilder } from "./builder-context";
import { FestiveLooks, useFestiveLooks } from "./builder-festive";
import { needsNumber } from "./builder-inspector";
import { newId } from "./builder-pages";
import { PanelHeader } from "./builder-panels";
import { SectionSketch } from "./builder-sketch";
import { SectionWriter, useSectionWriter } from "./builder-writer";
import { ScaledSection, useShopPreview } from "./store-preview";

type Shelf = "basic" | "ready" | "saved";
const GROUPS = Object.keys(SECTION_GROUPS) as SectionGroup[];
const Title = ({ children }: { children: ReactNode }) => <h3 className="pb-2 pt-4 text-[13px] font-semibold">{children}</h3>;

export function SectionPicker({ at, above, onClose }: { at: number; /** Over the page's main part. */ above?: boolean; onClose: () => void }) {
  const t = useTranslations("Commerce.storeEditor");
  const tr = useTranslations("Commerce.storeReady") as unknown as ReadyT;
  const { view, doc, insertSection } = useBuilder();
  const preview = useShopPreview(view);
  const add = (section: ShopSection) => { insertSection(section, at, above); onClose(); };
  /** A ready-made or saved section, listed by the name it was picked by. */
  const addNamed = (section: ShopSection, name: string) => add({ ...structuredClone(section), id: newId(), name: name.slice(0, 40).trim() });
  const writer = useSectionWriter(null, add);
  const [shelf, setShelf] = useState<Shelf>("basic");
  const [query, setQuery] = useState("");
  const wanted = useDeferredValue(query.trim().toLowerCase());
  const has = (words: string) => !wanted || words.toLowerCase().includes(wanted);
  const ready = useMemo(() => READY_SECTIONS.map((entry) => ({ id: entry.id, group: entry.group, section: readySection(entry, tr, entry.id.padEnd(6, "0")) })), [tr]);

  // A search looks on every shelf at once.
  const basic = wanted || shelf === "basic"
    ? GROUPS.map((id) => ({ id, types: (SECTION_GROUPS[id] as readonly ShopSectionType[]).filter((type) => has(`${t(`sections.${type}`)} ${t(`sectionHints.${type}` as never)}`)) })).filter((g) => g.types.length) : [];
  const made = wanted || shelf === "ready"
    ? GROUPS.map((id) => ({ id, entries: ready.filter((e) => e.group === id && has(`${tr(`names.${e.id}`)} ${t(`sectionGroups.${id}`)}`)) })).filter((g) => g.entries.length) : [];
  const saved = wanted || shelf === "saved" ? (doc.saved ?? []).filter((s) => has(`${s.name} ${t(`sections.${s.section.type}`)}`)) : [];
  const festive = useFestiveLooks(!!wanted || shelf === "ready", has);

  return (
    <>
      <PanelHeader title={t("addSection")} onBack={onClose} backLabel={t("backToSections")} />
      <div className="shrink-0 space-y-2 border-b border-border px-4 py-3">
        <div className="relative">
          <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
          <Input autoFocus type="search" className="pl-9" aria-label={t("searchSections")} placeholder={t("searchSections")} value={query} onChange={(e) => setQuery(e.target.value)} />
        </div>
        {!wanted && (
          <SegmentedControl size="sm" aria-label={t("library.show")} value={shelf} onValueChange={setShelf}
            options={(["basic", "ready", "saved"] as const).map((value) => ({ value, label: t(`library.${value}`) }))} />
        )}
      </div>
      <div key={wanted ? "search" : shelf} className="min-h-0 flex-1 overflow-y-auto px-4 pb-4">
        {!wanted && shelf === "basic" && <div className="pt-3"><SectionWriter writer={writer} /></div>}
        {basic.map(({ id, types }) => (
          <section key={id}>
            <Title>{t(`sectionGroups.${id}`)}</Title>
            <div className="grid grid-cols-2 gap-2">
              {types.map((type) => (
                <button key={type} type="button" title={t(`sectionHints.${type}` as never)} onClick={() => add(newSection(type, newId()))}
                  className="flex flex-col overflow-hidden rounded-xl border border-border bg-card text-left outline-none transition-colors hover:border-primary focus-visible:ring-2 focus-visible:ring-ring">
                  <span className="block w-full bg-muted/60 p-2"><SectionSketch type={type} className="block w-full" /></span>
                  <span className="px-2.5 py-2 text-[13px] font-medium leading-tight">{t(`sections.${type}`)}</span>
                </button>
              ))}
            </div>
          </section>
        ))}

        {!wanted && shelf === "ready" && <p className="pt-3 text-xs text-muted-foreground">{t("library.readyNote")}</p>}
        {made.map(({ id, entries }) => (
          <section key={id}>
            <Title>{wanted ? `${t("library.ready")}: ${t(`sectionGroups.${id}`)}` : t(`sectionGroups.${id}`)}</Title>
            <ul className="space-y-3">
              {entries.map((entry) => (
                <SectionCard key={entry.id} name={tr(`names.${entry.id}`)} note={needsNumber(entry.section) && !view.preview.whatsappPhone ? t("chatNeedsNumber") : undefined} picture={() => preview.drawSection(doc, entry.section, true)} onAdd={() => addNamed(entry.section, tr(`names.${entry.id}`))} />
              ))}
            </ul>
          </section>
        ))}
        <FestiveLooks looks={festive} preview={preview} at={at} above={above} onClose={onClose} />

        {!wanted && shelf === "saved" && <div className="pt-3"><ImportSection preview={preview} /></div>}
        {wanted && saved.length > 0 && <Title>{t("library.saved")}</Title>}
        {saved.length > 0 && (
          <ul className="space-y-3 pt-3">
            {saved.map((entry) => (
              <SavedCard key={entry.id} entry={entry} picture={() => preview.drawSection(doc, entry.section)} onAdd={() => addNamed(entry.section, entry.name)} />
            ))}
          </ul>
        )}
        {!wanted && shelf === "saved" && saved.length === 0 && (
          <div className="px-2 pt-8 text-center">
            <p className="text-[13px] font-semibold">{t("library.empty")}</p>
            <p className="mt-1 text-xs text-muted-foreground">{t("library.emptyHint")}</p>
          </div>
        )}
        {wanted && !basic.length && !made.length && !festive.length && !saved.length && <p className="pt-6 text-center text-[13px] text-muted-foreground">{t("noSectionFound")}</p>}
      </div>
    </>
  );
}

/** A section as it looks in this shop, with its name; pressing it adds it. `below`: what opens under it. */
function SectionCard({ name, note, picture, onAdd, tools, below }: { name: string; note?: string; picture: () => ReactNode; onAdd: () => void; tools?: ReactNode; below?: ReactNode }) {
  const t = useTranslations("Commerce.storeEditor");
  return (
    <li className="group relative overflow-hidden rounded-xl border border-border bg-card transition-colors hover:border-primary">
      <ScaledSection className="max-h-52">{picture}</ScaledSection>
      <div className="flex min-h-10 items-center gap-1 border-t border-border py-1 pl-3 pr-1">
        <span className="min-w-0 flex-1 truncate text-[13px] font-medium" title={name}>{name}</span>
        {tools && <span className="relative z-10 flex">{tools}</span>}
      </div>
      {note && <p className="px-3 pb-2 text-xs text-muted-foreground">{note}</p>}
      {below && <div className="relative z-10 space-y-2 border-t border-border bg-card p-3">{below}</div>}
      {/* Over the card, not around it: the picture inside has buttons of its own. */}
      <button type="button" aria-label={t("library.add", { name })} onClick={onAdd} className="absolute inset-0 rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring" />
    </li>
  );
}

function SavedCard({ entry: { id, name, section }, picture, onAdd }: { entry: SavedSection; picture: () => ReactNode; onAdd: () => void }) {
  const t = useTranslations("Commerce.storeEditor");
  const { doc, update } = useBuilder();
  /** Shown when the browser does not let us copy. */
  const [code, setCode] = useState<string | null>(null);
  const share = async () => {
    const text = sectionCode(name, section);
    try {
      await navigator.clipboard.writeText(text);
      toast.success(t("library.codeCopied"));
    } catch { setCode(text); }
  };
  return (
    <SectionCard name={name} picture={picture} onAdd={onAdd}
      tools={(
        <>
          <Button type="button" size="icon-sm" variant="ghost" aria-label={t("library.copyCode", { name })} title={t("library.copyCode", { name })} onClick={() => void share()}><Share2 /></Button>
          <Button type="button" size="icon-sm" variant="ghost" aria-label={t("dropKept", { name })} title={t("dropKept", { name })}
            onClick={() => { const rest = doc.saved!.filter((s) => s.id !== id); update({ saved: rest.length ? rest : undefined }); }}><Trash2 /></Button>
        </>
      )}
      below={code && (
        <>
          <p className="text-xs font-medium">{t("library.codeFailed")}</p>
          <Textarea readOnly autoFocus rows={3} aria-label={t("library.codeFailed")} value={code} onFocus={(e) => e.target.select()} className="max-h-24 break-all" />
          <div className="flex justify-end"><Button type="button" size="sm" variant="outline" onClick={() => setCode(null)}>{t("library.codeClose")}</Button></div>
        </>
      )} />
  );
}

/** Pasting a code from another shop: what it holds is shown first, then kept with the saved sections. */
function ImportSection({ preview }: { preview: ReturnType<typeof useShopPreview> }) {
  const t = useTranslations("Commerce.storeEditor");
  const { doc, addSaved } = useBuilder();
  const id = useId();
  const opener = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [pasted, setPasted] = useState("");
  const found = useMemo(() => (pasted.trim() ? readSectionCode(pasted) : null), [pasted]);
  const bad = !!pasted.trim() && !found;
  const close = () => { setOpen(false); setPasted(""); requestAnimationFrame(() => opener.current?.focus()); };
  if (!open) return <Button ref={opener} type="button" variant="outline" className="w-full" onClick={() => setOpen(true)}><Download />{t("library.import")}</Button>;
  return (
    <div className="space-y-2">
      <Label htmlFor={id} className="text-[13px] font-medium">{t("library.paste")}</Label>
      <Textarea id={id} autoFocus rows={3} spellCheck={false} className="max-h-24 break-all" value={pasted} aria-invalid={bad || undefined} aria-describedby={`${id}-hint`} onChange={(e) => setPasted(e.target.value)} />
      <p id={`${id}-hint`} role={bad ? "alert" : undefined} className={bad ? "text-xs text-destructive" : "text-xs text-muted-foreground"}>{t(bad ? "library.bad" : found ? "library.left" : "library.pasteHint")}</p>
      {found && (
        <div className="overflow-hidden rounded-xl border border-border">
          <ScaledSection className="max-h-52">{() => preview.drawSection(doc, found.section)}</ScaledSection>
          <p className="truncate border-t border-border px-3 py-2 text-[13px] font-medium">{found.name}</p>
        </div>
      )}
      <div className="flex justify-end gap-2">
        <Button type="button" size="sm" variant="ghost" onClick={close}>{t("library.cancel")}</Button>
        <Button type="button" size="sm" variant="outline" disabled={!found} onClick={() => { if (found && addSaved(found.name, found.section)) { toast.success(t("library.imported")); close(); } }}>{t("library.importDo")}</Button>
      </div>
    </div>
  );
}
