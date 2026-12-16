"use client";

/** The builder's settings panel: everything about the one thing that is selected (a section, the header, the footer, a module or a store page). */
import { useTranslations } from "next-intl";
import { ArrowDown, ArrowUp, BookmarkPlus, ClipboardCopy, Copy, Ellipsis, Eye, EyeOff, MousePointerClick, PanelBottom, PanelTop, Plus, Trash2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { REWRITTEN_SECTIONS } from "@/lib/ai/section-writer-limits";
import {
  allSections, fieldsOf, MODULE_SPECS, moduleOf, SECTION_SPECS, SECTION_STYLE_OPTIONS, SHOP_CONTENT_LIMITS,
  type BlockKind, type SectionStyle, type ShopMenuLink, type ShopModuleId, type ShopPageSlug, type ShopSection,
} from "@/lib/commerce/shop-sections";
import { schemeColors, SHOP_SCHEMES, SHOP_TEXT_LIMITS } from "@/lib/commerce/shop-templates";
import { useBuilder } from "./builder-context";
import { BlockOutline, partText, useBlockName, useSectionBlocks, type Blocks } from "./builder-block-list";
import { ChoiceField, Field, FieldGroup, ImageInput, LinkInput, MoreOptions, SpecField, SpecFields } from "./builder-fields";
import { MODULE_ICON } from "./builder-icons";
import { ListingInspector, OwnPageInspector } from "./builder-own-page";
import { Shell } from "./builder-panels";
import { RichInput } from "./builder-rich";
import { LayoutChoice, StyleChoice } from "./builder-theme";
import { SectionWriter, useSectionWriter } from "./builder-writer";

type CountedT = (key: string, values: Record<string, string | number>) => string;

/** `outlined`: the outline is beside it, with the blocks of the sections it lists. */
export function Inspector({ onBack, outlined = false }: { onBack?: () => void; outlined?: boolean }) {
  const { selection, doc, sections } = useBuilder();
  if (!selection) return <NothingSelected />;
  switch (selection.kind) {
    case "section": {
      const section = allSections(doc).find((s) => s.id === selection.id);
      return section ? <SectionInspector key={section.id} section={section} item={selection.item} listed={outlined && sections.includes(section)} onBack={onBack} /> : <NothingSelected />;
    }
    case "header": return <HeaderInspector onBack={onBack} />;
    case "footer": return <FooterInspector onBack={onBack} />;
    case "module": return <ModuleInspector key={selection.id} id={selection.id} onBack={onBack} />;
    case "own": return <OwnPageInspector key={selection.id} id={selection.id} onBack={onBack} />;
    case "listing": return <ListingInspector onBack={onBack} />;
    case "page": return <PageInspector key={selection.slug} slug={selection.slug} onBack={onBack} />;
  }
}

function NothingSelected() {
  const t = useTranslations("Commerce.storeEditor");
  const keys: [string, string][] = [["Ctrl Z", t("undo")], ["Ctrl Y", t("redo")], ["Ctrl C", t("copySection")], ["Ctrl V", t("pasteSection")], ["Del", t("removeItem")], ["Ctrl S", t("saveDraft")], ["Esc", t("closeSettings")]];
  return (
    <div className="flex flex-1 flex-col items-center justify-center px-6 text-center">
      <MousePointerClick className="size-6 text-muted-foreground" aria-hidden />
      <p className="mt-3 text-[15px] font-semibold">{t("pickTitle")}</p>
      <p className="mt-1 text-[13px] text-muted-foreground">{t("pickSection")}</p>
      <dl className="mt-6 w-full max-w-56 space-y-2 text-left text-xs">
        {keys.map(([key, label]) => (
          <div key={key} className="flex items-center justify-between gap-3">
            <dt className="text-muted-foreground">{label}</dt>
            <dd><kbd className="rounded-md border border-border bg-muted px-1.5 py-0.5 font-sans text-xs">{key}</kbd></dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Section

/** Sections whose pictures, names and prices are the products' own. */
const PRODUCT_SECTIONS: ReadonlySet<ShopSection["type"]> = new Set(["product_grid", "featured_collection", "best_sellers", "featured_product", "recently_viewed"]);

/** Sections that show nothing, or a text without its button, until the shop has a WhatsApp number. */
export const needsNumber = ({ type, items }: ShopSection): boolean => type === "whatsapp" || type === "signup" || (type === "blocks" && items.some((item) => item.kind === "chat"));

function SectionInspector({ section, item, listed, onBack }: { section: ShopSection; item?: number; /** Its blocks are in the outline beside it. */ listed: boolean; onBack?: () => void }) {
  const t = useTranslations("Commerce.storeEditor");
  const { view, setSection, duplicateSection, removeSection, copySection, keepSection, canEdit } = useBuilder();
  const blocks = useSectionBlocks(section);
  const writer = useSectionWriter(section);
  const spec = SECTION_SPECS[section.type];
  const name = t(`sections.${section.type}`);
  if (blocks && item !== undefined && section.items[item]) return <BlockInspector key={item} blocks={blocks} index={item} owner={name} closes={!onBack} />;
  return (
    <Shell onBack={onBack} title={name} hint={t(`sectionHints.${section.type}` as never)}
      actions={canEdit && (
        <DropdownMenu>
          <DropdownMenuTrigger render={<Button type="button" size="icon-sm" variant="ghost" aria-label={t("more")} title={t("more")} />}><Ellipsis /></DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-52">
            <DropdownMenuItem onClick={() => setSection(section.id, { hidden: !section.hidden })}>{section.hidden ? <Eye /> : <EyeOff />}{section.hidden ? t("show") : t("hide")}</DropdownMenuItem>
            <DropdownMenuItem onClick={() => duplicateSection(section.id)}><Copy />{t("duplicate")}</DropdownMenuItem>
            <DropdownMenuItem onClick={() => copySection(section.id)}><ClipboardCopy />{t("copySection")}</DropdownMenuItem>
            <DropdownMenuItem onClick={() => keepSection(section.id, partText(section.settings, ...section.items) ?? name)}><BookmarkPlus />{t("keepSection")}</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      footer={canEdit && <RemoveButton label={t("remove")} onClick={() => removeSection(section.id)} />}>
      {spec.fields.length > 0 && (
        <FieldGroup>
          {section.type === "banner" && <p className="text-xs text-muted-foreground">{t("bannerHint")}</p>}
          <SpecFields fields={spec.fields} values={section.settings} idPrefix={section.id} tucked={section.type === "blocks"} onChange={(settings, key) => setSection(section.id, { settings }, key)} />
        </FieldGroup>
      )}
      {needsNumber(section) && !view.preview.whatsappPhone && <p className="border-b border-border px-4 py-3 text-xs text-muted-foreground">{t("chatNeedsNumber")}</p>}
      {PRODUCT_SECTIONS.has(section.type) && (
        <p className="border-b border-border px-4 py-3 text-xs text-muted-foreground">
          {t("productPhotos")} <a href="/commerce/catalogue" target="_blank" rel="noopener noreferrer" className="font-medium text-primary underline-offset-2 hover:underline">{t("openProducts")}</a>
        </p>
      )}
      {blocks && !listed && <FieldGroup title={t("blocks")}><div className="-mx-2"><BlockOutline blocks={blocks} /></div></FieldGroup>}
      {canEdit && REWRITTEN_SECTIONS.includes(section.type) && <div className="border-b border-border px-4 py-3"><SectionWriter writer={writer} /></div>}
      <SectionLook section={section} />
    </Shell>
  );
}

const RemoveButton = ({ label, disabled, onClick }: { label: string; disabled?: boolean; onClick: () => void }) => (
  <Button type="button" variant="ghost" className="w-full text-destructive hover:text-destructive" disabled={disabled} onClick={onClick}><Trash2 />{label}</Button>
);

/** One block of a section or module, with the way back to it. */
function BlockInspector({ blocks, index, owner, closes }: { blocks: Blocks; index: number; owner: string; closes: boolean }) {
  const t = useTranslations("Commerce.storeEditor");
  const { canEdit } = useBuilder();
  const { spec, items, id, onPick, onChange } = blocks;
  const title = useBlockName()(blocks, index);
  const item = items[index];
  return (
    <Shell title={spec.kinds ? t(`choices.kind.${item.kind as BlockKind}`) : title} hint={owner} onBack={() => onPick(null)} closes={closes}
      actions={canEdit && (
        <Button type="button" size="icon-sm" variant="ghost" disabled={items.length >= spec.max} aria-label={t("duplicate")} title={t("duplicate")}
          onClick={() => { onChange([...items.slice(0, index + 1), { ...item }, ...items.slice(index + 1)]); onPick(index + 1); }}><Copy /></Button>
      )}
      footer={canEdit && <RemoveButton label={t("removeItem")} disabled={items.length <= spec.min} onClick={() => { onChange(items.filter((_, i) => i !== index)); onPick(null); }} />}>
      <FieldGroup>
        <SpecFields fields={fieldsOf(spec, item).filter((f) => f.key !== "kind" && f.key !== "col")} values={item} idPrefix={`${id}-${index}`} tucked={!!spec.kinds}
          onChange={(next, key) => onChange(items.map((it, i) => (i === index ? next : it)), key)} />
      </FieldGroup>
    </Shell>
  );
}

/** Colors, spacing, width and where a section shows. A default is not stored. */
function SectionLook({ section }: { section: ShopSection }) {
  const t = useTranslations("Commerce.storeEditor");
  const { theme, setSection, canEdit } = useBuilder();
  const set = <K extends keyof SectionStyle>(key: K, value: SectionStyle[K]) => {
    const style = { ...section.style, [key]: value };
    if (value === SECTION_STYLE_OPTIONS[key][0]) delete style[key];
    setSection(section.id, { style: Object.keys(style).length ? style : undefined });
  };
  const scheme = section.style?.scheme ?? "page";
  const choice = (key: Exclude<keyof SectionStyle, "scheme">) => (
    <ChoiceField key={key} label={t(`sectionStyle.${key}.label`)} value={section.style?.[key] ?? SECTION_STYLE_OPTIONS[key][0]}
      options={(SECTION_STYLE_OPTIONS[key] as readonly string[]).map((o) => ({ value: o, label: t(`sectionStyle.${key}.${o}` as never) }))}
      onChange={(v) => set(key, v as never)} />
  );
  return (
    <FieldGroup title={t("sectionLook")}>
      <Field label={t("sectionStyle.scheme.label")}>
        <div role="group" aria-label={t("sectionStyle.scheme.label")} className="grid grid-cols-5 gap-1.5">
          {SHOP_SCHEMES.map((id) => {
            const colors = schemeColors(theme.colors, id);
            const on = scheme === id;
            const name = t(`sectionStyle.scheme.${id}`);
            return (
              <button key={id} type="button" aria-pressed={on} aria-label={name} title={name} disabled={!canEdit} onClick={() => set("scheme", id)}
                className={cn("flex aspect-square flex-col items-center justify-center gap-1 rounded-xl border text-[15px] font-semibold outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  on ? "border-primary ring-1 ring-primary" : "border-border")} style={{ background: colors.background, color: colors.text }}>
                <span aria-hidden>Aa</span>
                <span aria-hidden className="h-1.5 w-5 rounded-full" style={{ background: colors.primary }} />
              </button>
            );
          })}
        </div>
        <p className="text-xs text-muted-foreground">{t(`sectionStyle.scheme.${scheme}`)}</p>
      </Field>
      {choice("space")}
      {choice("width")}
      {choice("show")}
      <MoreOptions>{choice("phoneSpace")}{choice("motion")}</MoreOptions>
    </FieldGroup>
  );
}

// ---------------------------------------------------------------------------
// Header and footer

function Links({ links, max, onChange, idPrefix }: { links: ShopMenuLink[]; max: number; onChange: (links: ShopMenuLink[], key?: string) => void; idPrefix: string }) {
  const t = useTranslations("Commerce.storeEditor");
  const { canEdit } = useBuilder();
  const set = (i: number, patch: Partial<ShopMenuLink>, key?: string) => onChange(links.map((l, j) => (j === i ? { ...l, ...patch } : l)), key);
  const swap = (i: number, j: number) => { const next = [...links]; [next[i], next[j]] = [next[j], next[i]]; onChange(next); };
  return (
    <>
      {links.length > 0 && (
        <ul className="space-y-2">
          {links.map((link, i) => (
            <li key={i} className="space-y-2 rounded-xl border border-border p-2.5">
              <Input aria-label={t("linkLabel")} placeholder={t("linkLabel")} disabled={!canEdit} maxLength={40} value={link.label} onChange={(e) => set(i, { label: e.target.value }, `${idPrefix}-${i}`)} />
              <LinkInput id={`${idPrefix}-${i}`} label={t("fields.link")} value={link.link} onChange={(v) => set(i, { link: v ?? "/" })} />
              {canEdit && (
                <div className="flex items-center gap-1">
                  <Button type="button" size="icon-sm" variant="ghost" disabled={i === 0} aria-label={t("moveUp")} title={t("moveUp")} onClick={() => swap(i, i - 1)}><ArrowUp /></Button>
                  <Button type="button" size="icon-sm" variant="ghost" disabled={i === links.length - 1} aria-label={t("moveDown")} title={t("moveDown")} onClick={() => swap(i, i + 1)}><ArrowDown /></Button>
                  <Button type="button" size="sm" variant="ghost" className="ml-auto" onClick={() => onChange(links.filter((_, j) => j !== i))}><Trash2 />{t("removeItem")}</Button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {canEdit && links.length < max && <Button type="button" variant="outline" size="sm" onClick={() => onChange([...links, { label: "", link: "/all" }])}><Plus />{t("addLink")}</Button>}
    </>
  );
}

function HeaderInspector({ onBack }: { onBack?: () => void }) {
  const t = useTranslations("Commerce.storeEditor");
  const ts = useTranslations("Commerce.storeSite");
  const { doc, setTheme, update, canEdit } = useBuilder();
  return (
    <Shell title={t("header")} hint={t("headerHint")} onBack={onBack} actions={<PanelTop className="size-4 shrink-0 text-muted-foreground" aria-hidden />}>
      <FieldGroup>
        <Field id="theme-logo" label={ts("logo")}><ImageInput id="theme-logo" value={doc.theme.logo} onChange={(logo) => setTheme({ logo }, "theme-logo")} /></Field>
        <LayoutChoice part="header" />
        <StyleChoice name="search" />
      </FieldGroup>
      <FieldGroup title={t("announcementTitle")}>
        <Field id="theme-announcement" label={ts("announcement")} hint={t("announcementHint")}>
          <Input id="theme-announcement" disabled={!canEdit} maxLength={SHOP_TEXT_LIMITS.announcement} value={doc.theme.announcement ?? ""} placeholder={ts("announcementPlaceholder")}
            onChange={(e) => setTheme({ announcement: e.target.value || null }, "theme-announcement")} />
        </Field>
      </FieldGroup>
      <FieldGroup title={t("menuTitle")}>
        <p className="text-xs text-muted-foreground">{t("menuHint")}</p>
        <Links links={doc.menu} max={SHOP_CONTENT_LIMITS.menu} idPrefix="menu" onChange={(menu, key) => update({ menu }, key)} />
      </FieldGroup>
    </Shell>
  );
}

function FooterInspector({ onBack }: { onBack?: () => void }) {
  const t = useTranslations("Commerce.storeEditor");
  const ts = useTranslations("Commerce.storeSite");
  const tp = useTranslations("ShopPublic");
  const { doc, update, setTheme, canEdit } = useBuilder();
  const { footer } = doc;
  const contact = (key: keyof typeof footer.contact, value: string) => update({ footer: { ...footer, contact: { ...footer.contact, [key]: value || null } } }, `contact-${key}`);
  return (
    <Shell title={t("footer")} hint={t("footerHint")} onBack={onBack} actions={<PanelBottom className="size-4 shrink-0 text-muted-foreground" aria-hidden />}>
      <FieldGroup>
        <LayoutChoice part="footer" />
        <Field id="footer-text" label={t("footerText")}>
          <Textarea id="footer-text" rows={2} maxLength={300} disabled={!canEdit} value={footer.text ?? ""} placeholder={tp("footerNote")}
            onChange={(e) => update({ footer: { ...footer, text: e.target.value || null } }, "footer-text")} />
        </Field>
      </FieldGroup>
      <FieldGroup title={t("footerMenu")}>
        <p className="text-xs text-muted-foreground">{t("footerPagesHint")}</p>
        <Links links={footer.links} max={SHOP_CONTENT_LIMITS.footerLinks} idPrefix="footer" onChange={(links, key) => update({ footer: { ...footer, links } }, key)} />
      </FieldGroup>
      <FieldGroup title={t("contactTitle")}>
        {(["phone", "email", "hours"] as const).map((key) => (
          <Field key={key} id={`contact-${key}`} label={t(`contact.${key}`)}>
            <Input id={`contact-${key}`} disabled={!canEdit} maxLength={key === "phone" ? 24 : 120} value={footer.contact[key] ?? ""} onChange={(e) => contact(key, e.target.value)} />
          </Field>
        ))}
        <Field id="contact-address" label={t("contact.address")}>
          <Textarea id="contact-address" rows={3} maxLength={300} disabled={!canEdit} value={footer.contact.address ?? ""} onChange={(e) => contact("address", e.target.value)} />
        </Field>
      </FieldGroup>
      <FieldGroup title={t("socialTitle")}>
        {(["instagram", "facebook", "youtube"] as const).map((key) => (
          <Field key={key} id={`social-${key}`} label={ts(`social.${key}`)}>
            <Input id={`social-${key}`} inputMode="url" disabled={!canEdit} placeholder="https://" value={doc.theme.social[key] ?? ""}
              onChange={(e) => setTheme({ social: { ...doc.theme.social, [key]: e.target.value || null } }, `social-${key}`)} />
          </Field>
        ))}
      </FieldGroup>
    </Shell>
  );
}

// ---------------------------------------------------------------------------
// Module

function ModuleInspector({ id, onBack }: { id: ShopModuleId; onBack?: () => void }) {
  const t = useTranslations("Commerce.storeEditor");
  const { doc, update, canEdit, view } = useBuilder();
  const spec = MODULE_SPECS[id];
  const entry = moduleOf(doc.modules, id);
  const Icon = MODULE_ICON[id];
  const set = (patch: Partial<typeof entry>, key?: string) => update({ modules: { ...doc.modules, [id]: { ...entry, ...patch } } }, key);
  const { selection, select } = useBuilder();
  const name = t(`modules.${id}.name` as never);
  const item = selection?.kind === "module" && selection.item !== undefined && entry.items[selection.item] ? selection.item : null;
  const blocks: Blocks | null = spec.items ? {
    spec: spec.items, items: entry.items, id, active: item, empty: () => moduleOf(undefined, id).items[0], name: (n) => (t as unknown as CountedT)(`items.${id}`, { n }),
    onPick: (i) => select({ kind: "module", id, item: i ?? undefined }), onChange: (items, key) => set({ items }, key),
  } : null;
  if (blocks && item !== null) return <BlockInspector key={item} blocks={blocks} index={item} owner={name} closes={!onBack} />;
  return (
    <Shell title={name} hint={t(`modules.${id}.hint` as never)} onBack={onBack} actions={<Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />}>
      <FieldGroup>
        <label className="flex items-center justify-between gap-3 text-[13px] font-medium">
          {t("moduleOn")}
          <Switch checked={entry.on} disabled={!canEdit} aria-label={name} onCheckedChange={(on) => set({ on })} />
        </label>
        {id === "chat_button" && !view.preview.whatsappPhone && <p className="text-xs text-muted-foreground">{t("chatNeedsNumber")}</p>}
        {spec.fields.map((f) => (
          <SpecField key={f.key} field={f} values={entry.settings} idPrefix={id} onChange={(settings, key) => set({ settings }, key)} />
        ))}
      </FieldGroup>
      {blocks && <FieldGroup title={t("blocks")}><div className="-mx-2"><BlockOutline blocks={blocks} /></div></FieldGroup>}
    </Shell>
  );
}

// ---------------------------------------------------------------------------
// Store page

function PageInspector({ slug, onBack }: { slug: ShopPageSlug; onBack?: () => void }) {
  const t = useTranslations("Commerce.storeEditor");
  const tp = useTranslations("ShopPublic");
  const { doc, update, canEdit } = useBuilder();
  const { pages } = doc;
  const title = tp(`pages.${slug}`);
  if (slug === "about" || slug === "contact") {
    const value = pages[slug];
    const set = (patch: Partial<typeof pages.about>, key: string) => update({ pages: { ...pages, [slug]: { ...value, ...patch } } }, key);
    return (
      <Shell title={title} hint={t("pageOnHint")} onBack={onBack}>
        <FieldGroup>
          <Field id="page-title" label={t("fields.title")}>
            <Input id="page-title" maxLength={80} disabled={!canEdit} value={value.title ?? ""} placeholder={title} onChange={(e) => set({ title: e.target.value || null }, "page-title")} />
          </Field>
          {slug === "about" && <Field id="page-image" label={t("fields.image")}><ImageInput id="page-image" value={pages.about.image} onChange={(image) => set({ image }, "page-image")} /></Field>}
          <Field id="page-body" label={t("fields.text")} hint={slug === "contact" ? t("contactPageHint") : undefined}>
            <RichInput id="page-body" label={t("fields.text")} rows={slug === "about" ? 12 : 6} max={slug === "about" ? 5000 : 2000} value={value.body} onChange={(body) => set({ body }, "page-body")} />
          </Field>
        </FieldGroup>
      </Shell>
    );
  }
  if (slug === "faq") {
    const { items } = pages.faq;
    const set = (next: typeof items, key?: string) => update({ pages: { ...pages, faq: { ...pages.faq, items: next } } }, key);
    return (
      <Shell title={title} hint={t("pageOnHint")} onBack={onBack}>
        <FieldGroup>
          {items.map((item, i) => (
            <div key={i} className="space-y-2 rounded-xl border border-border p-2.5">
              <Input aria-label={t("fields.question")} placeholder={t("fields.question")} maxLength={160} disabled={!canEdit} value={item.question}
                onChange={(e) => set(items.map((x, j) => (j === i ? { ...x, question: e.target.value } : x)), `faq-q-${i}`)} />
              <RichInput id={`faq-a-${i}`} label={t("fields.answer")} rows={3} max={1000} value={item.answer} onChange={(v) => set(items.map((x, j) => (j === i ? { ...x, answer: v ?? "" } : x)), `faq-a-${i}`)} />
              {canEdit && <Button type="button" variant="ghost" size="sm" onClick={() => set(items.filter((_, j) => j !== i))}><Trash2 />{t("removeItem")}</Button>}
            </div>
          ))}
          {canEdit && items.length < 30 && <Button type="button" variant="outline" size="sm" onClick={() => set([...items, { question: "", answer: "" }])}><Plus />{t("addQuestion")}</Button>}
        </FieldGroup>
      </Shell>
    );
  }
  return (
    <Shell title={title} hint={t("policyHint")} onBack={onBack}>
      <FieldGroup>
        <Field id="policy-note" label={t("policyNote")}>
          <RichInput id="policy-note" label={t("policyNote")} rows={8} max={4000} value={doc.policies[slug]} onChange={(v) => update({ policies: { ...doc.policies, [slug]: v } }, "policy-note")} />
        </Field>
      </FieldGroup>
    </Shell>
  );
}
