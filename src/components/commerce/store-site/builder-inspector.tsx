"use client";

/** The builder's settings panel: everything about the one thing that is selected (a section, the header, the footer, a module or a store page). */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { ArrowDownToLine, ArrowUpToLine, BookmarkPlus, ClipboardCopy, Copy, Ellipsis, Eye, EyeOff, Link2, MousePointerClick, Paintbrush, PaintRoller, PanelBottom, PanelTop, PencilLine, Plus, Trash2, Unlink } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { REWRITTEN_SECTIONS } from "@/lib/ai/section-writer-limits";
import {
  allSections, childrenOf, fieldsOf, groupsOver, MODULE_SPECS, moduleOf, reachesEdge, SECTION_SPECS, SHOP_CONTENT_LIMITS,
  type BlockKind, type FieldValues, type ShopModuleId, type ShopPageSlug, type ShopSection,
} from "@/lib/commerce/shop-sections";
import { SHOP_TEXT_LIMITS, SOCIAL_KEYS, type ShopSocial } from "@/lib/commerce/shop-templates";
import { groupLink } from "@/components/shop-public/shop-section-blocks";
import { BlockMenuItems, heldBy, partText, putBlocks, useBlockName, type Blocks } from "./builder-block-menu";
import { defaultOf, isDesign, pasteLook, withoutDefaults } from "./builder-blocks";
import { useBuilder, usePageName, useSectionName, type SectionPage } from "./builder-context";
import { AddToGroup, BlockNameInput, BlockOutline, SectionNameInput, useSectionBlocks } from "./builder-block-list";
import { HeaderDesign } from "./builder-design";
import { Field, FieldGroup, ImageInput, MoreOptions, SpecField, SpecFields } from "./builder-fields";
import { duplicateItem, removeItem, sideOfGroup } from "./builder-groups";
import { MODULE_ICON } from "./builder-icons";
import { canLinkTo, pagesWith, sectionPages } from "./builder-links";
import { BlockLook, GroupFields, KIND_NAMES, SectionLook, SettingsTabs } from "./builder-look";
import { MenuLinks } from "./builder-menu";
import { DesignInspector, ListMainInspector, ProductMainInspector } from "./builder-main";
import { ListingInspector, OwnPageInspector } from "./builder-own-page";
import { hasMainSettings, MAIN, mainPageOf, pageOfSection, placesOf, withModule } from "./builder-pages";
import { Shell } from "./builder-panels";
import { RichInput } from "./builder-rich";
import { LayoutChoice, StyleChoice } from "./builder-theme";
import { FooterMore, PopupFields, SeveralTexts } from "./builder-shop-parts";
import { TabsFields } from "./builder-tabs";
import { SectionWriter, useSectionWriter } from "./builder-writer";

type CountedT = (key: string, values: Record<string, string | number>) => string;

/** `outlined`: the outline is beside it, with the blocks of the sections it lists. */
export function Inspector({ onBack, outlined = false }: { onBack?: () => void; outlined?: boolean }) {
  const { selection, doc, sections, page } = useBuilder();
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
    case "design": return <DesignInspector key={selection.id} id={selection.id} onBack={onBack} />;
    case "main": {
      const main = mainPageOf(doc, page);
      return main === "product" ? <ProductMainInspector key={page} onBack={onBack} /> : hasMainSettings(main) ? <ListMainInspector key={page} onBack={onBack} /> : <NothingSelected />;
    }
    case "listing": return <ListingInspector onBack={onBack} />;
    case "page": return <PageInspector key={selection.slug} slug={selection.slug} onBack={onBack} />;
  }
}

function NothingSelected() {
  const t = useTranslations("Commerce.storeEditor");
  const keys: [string, string][] = [["Ctrl Z", t("undo")], ["Ctrl Y", t("redo")], ["Ctrl C", t("blockMenu.copy")], ["Ctrl V", t("blockMenu.paste")], ["Ctrl D", t("duplicate")], ["Del", t("removeItem")], ["Ctrl S", t("saveDraft")], ["Ctrl \\", t("hidePanels")], ["Esc", t("closeSettings")]];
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

/** Fields that need other words in one type of section. */
const SECTION_NAMES: Partial<Record<ShopSection["type"], Record<string, string>>> = {
  slideshow: { gap: "slideGap" }, gallery: { shape: "pictureShape", gap: "pictureGap" }, image_text: { shape: "pictureShape" }, columns: { shape: "pictureShape" }, collection_list: { shape: "pictureShape" },
};

/** The settings that do something in a section as it is now: a layer lies over tiles with words on a picture, and a panel keeps its picture inside. */
const usedFields = ({ type, settings, items, style }: ShopSection) => SECTION_SPECS[type].fields.filter(({ key }) => {
  const look = settings.categoryLook;
  switch (key) {
    case "overlay": case "shadeColor": case "shadeLook":
      return type === "categories" ? items.some((item) => item.image) && look !== "chips" && look !== "round" : type !== "collection_list" || settings.nameAt === "on";
    case "cardGap": case "rowGap": return type !== "categories" || (items.length > 0 && look !== "chips");
    case "toEdge": return reachesEdge(style);
    default: return true;
  }
});

/** The lines of the section menu that put a section on other pages too, and make this copy a section of its own again. */
function LinkMenuItems({ section }: { section: ShopSection }) {
  const t = useTranslations("Commerce.storeEditor");
  const { doc, linkSection, setSection, setPage, select } = useBuilder();
  const pageName = usePageName();
  const here = pageOfSection(doc, section.id), on = pagesWith(doc, section);
  const others = sectionPages(doc).filter((page) => page !== here && !on.includes(page));
  const link = (page: SectionPage) => {
    const id = linkSection(section.id, page);
    if (id) toast.success(t("linked.done", { page: pageName(page) }), { action: { label: t("linked.open"), onClick: () => { setPage(page); select({ kind: "section", id }); } } });
  };
  return (
    <>
      {others.length > 0 && (
        <DropdownMenuSub>
          <DropdownMenuSubTrigger><Link2 />{t("linked.to")}</DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="max-w-64">
            {others.map((page) => {
              const room = canLinkTo(doc, section, page);
              return <DropdownMenuItem key={page} disabled={!room} onClick={() => link(page)}><span className="min-w-0 truncate">{pageName(page)}</span>{!room && <span className="ml-auto pl-3 text-muted-foreground">{t("linked.full")}</span>}</DropdownMenuItem>;
            })}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      )}
      {on.length > 0 && <DropdownMenuItem onClick={() => setSection(section.id, { linked: undefined })}><Unlink />{t("linked.stop")}</DropdownMenuItem>}
    </>
  );
}

/** Says where else a linked section is, above its settings and those of its blocks. */
function LinkedNote({ section }: { section: ShopSection }) {
  const t = useTranslations("Commerce.storeEditor");
  const { doc } = useBuilder();
  const pageName = usePageName();
  const on = pagesWith(doc, section);
  return on.length > 0 && (
    <p className="flex gap-2 border-b border-border px-4 py-3 text-xs text-muted-foreground"><Link2 className="mt-0.5 size-3.5 shrink-0" aria-hidden /><span className="min-w-0 break-words">{t("linked.also", { pages: on.map(pageName).join(", ") })}</span></p>
  );
}

function SectionInspector({ section, item, listed, onBack }: { section: ShopSection; item?: number; /** Its blocks are in the outline beside it. */ listed: boolean; onBack?: () => void }) {
  const t = useTranslations("Commerce.storeEditor");
  const { doc, view, setSection, placeSection, duplicateSection, removeSection, copySection, keepSection, copiedLook, copyLook, pasteLook: pasteSectionLook, tabs, setTab, canEdit } = useBuilder();
  const blocks = useSectionBlocks(section);
  const writer = useSectionWriter(section);
  const spec = SECTION_SPECS[section.type];
  const name = useSectionName()(section);
  const [naming, setNaming] = useState(false);
  const nameField = useRef<HTMLInputElement>(null);
  // An empty column was picked on the page: the kinds of block to put in it are on the Content side.
  // On a page with a main part a section stands over it or under it.
  const main = mainPageOf(doc, pageOfSection(doc, section.id));
  const swap = () => { const places = placesOf(doc, pageOfSection(doc, section.id)); placeSection(section.id, section.above ? places[places.indexOf(MAIN) + 1] ?? null : MAIN); };
  const addTo = blocks?.addTo;
  useEffect(() => { if (addTo !== undefined) setTab("section", "content"); }, [addTo, setTab]);
  if (blocks && item !== undefined && section.items[item]) return <BlockInspector key={item} blocks={blocks} index={item} owner={name} listed={listed} closes={!onBack} note={<LinkedNote section={section} />} />;
  return (
    <Shell onBack={onBack} title={name} naming={naming ? <SectionNameInput ref={nameField} section={section} onDone={() => setNaming(false)} /> : undefined} hint={t(`sectionHints.${section.type}` as never)}
      actions={canEdit && (
        <DropdownMenu>
          <DropdownMenuTrigger render={<Button type="button" size="icon-sm" variant="ghost" aria-label={t("more")} title={t("more")} />}><Ellipsis /></DropdownMenuTrigger>
          {/* "Rename" hands the focus to the field, not back to this button: leaving the field would end it. */}
          <DropdownMenuContent align="end" className="w-60" finalFocus={() => nameField.current ?? true}>
            <DropdownMenuItem onClick={() => setNaming(true)}><PencilLine />{t("rename")}</DropdownMenuItem>
            <DropdownMenuItem onClick={() => setSection(section.id, { hidden: !section.hidden })}>{section.hidden ? <Eye /> : <EyeOff />}{section.hidden ? t("show") : t("hide")}</DropdownMenuItem>
            {main && <DropdownMenuItem onClick={swap}>{section.above ? <ArrowDownToLine /> : <ArrowUpToLine />}{t(section.above ? "sectionBelow" : "sectionAbove", { part: t(`mainPart.${main}`) })}</DropdownMenuItem>}
            <DropdownMenuItem onClick={() => duplicateSection(section.id)}><Copy />{t("duplicate")}</DropdownMenuItem>
            <DropdownMenuItem onClick={() => copySection(section.id)}><ClipboardCopy />{t("copySection")}</DropdownMenuItem>
            <LinkMenuItems section={section} />
            <DropdownMenuItem onClick={() => keepSection(section.id, section.name ?? partText(section.settings, ...section.items) ?? name)}><BookmarkPlus />{t("keepSection")}</DropdownMenuItem>
            <DropdownMenuItem onClick={() => copyLook(section.style)}><Paintbrush />{t("copyLook")}</DropdownMenuItem>
            {copiedLook && <DropdownMenuItem onClick={() => pasteSectionLook(section.id)}><PaintRoller />{t("pasteLook")}</DropdownMenuItem>}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      footer={canEdit && <RemoveButton label={t("remove")} onClick={() => removeSection(section.id)} />}>
      <SettingsTabs of="section" />
      <LinkedNote section={section} />
      {tabs.section === "design" ? <SectionLook section={section} /> : <>
      {spec.fields.length > 0 && (
        <FieldGroup>
          {section.type === "banner" && <p className="text-xs text-muted-foreground">{t("bannerHint")}</p>}
          <SpecFields fields={usedFields(section)} values={section.settings} idPrefix={section.id} tucked={section.type === "blocks"} names={SECTION_NAMES[section.type]}
            onChange={(settings, key) => setSection(section.id, { settings: withoutDefaults(spec.fields, settings) }, key)} />
          {section.type === "categories" && !section.items.length && <p className="text-xs text-muted-foreground">{t("categoriesHint")}</p>}
        </FieldGroup>
      )}
      {spec.fields.length === 0 && listed && <p className="border-b border-border px-4 py-3 text-xs text-muted-foreground">{t("blocksInList")}</p>}
      {needsNumber(section) && !view.preview.whatsappPhone && <p className="border-b border-border px-4 py-3 text-xs text-muted-foreground">{t("chatNeedsNumber")}</p>}
      {section.type === "shop_reviews" && <p className="border-b border-border px-4 py-3 text-xs text-muted-foreground">{t("reviewsHint")}</p>}
      {PRODUCT_SECTIONS.has(section.type) && (
        <p className="border-b border-border px-4 py-3 text-xs text-muted-foreground">
          {t("productPhotos")} <a href="/commerce/catalogue" target="_blank" rel="noopener noreferrer" className="font-medium text-primary underline-offset-2 hover:underline">{t("openProducts")}</a>
        </p>
      )}
      {blocks && !listed && <FieldGroup title={t("blocks")}><div className="-mx-2"><BlockOutline blocks={blocks} /></div></FieldGroup>}
      {canEdit && REWRITTEN_SECTIONS.includes(section.type) && <div className="border-b border-border px-4 py-3"><SectionWriter writer={writer} /></div>}
      </>}
    </Shell>
  );
}

const RemoveButton = ({ label, disabled, onClick }: { label: string; disabled?: boolean; onClick: () => void }) => (
  <Button type="button" variant="ghost" className="w-full text-destructive hover:text-destructive" disabled={disabled} onClick={onClick}><Trash2 />{label}</Button>
);

/** One block of a section or module, with the way back to it. */
function BlockInspector({ blocks, index, owner, listed = false, closes, note }: { blocks: Blocks; index: number; owner: string; /** The outline with it is beside it. */ listed?: boolean; closes: boolean; /** Above the settings. */ note?: ReactNode }) {
  const t = useTranslations("Commerce.storeEditor");
  const { canEdit, tabs, setTab, copiedBlock, copyBlockLook } = useBuilder();
  const { spec, items, id, onPick, onChange } = blocks, held = heldBy(blocks);
  const [naming, setNaming] = useState(false);
  const nameField = useRef<HTMLInputElement>(null);
  // An empty group that was picked is there to be filled: the kinds of block are on the Content side.
  const toFill = !listed && items[index].kind === "group" && !childrenOf(items, items[index].groupId as string).length;
  useEffect(() => { if (toFill) setTab("block", "content"); }, [toFill, setTab]);
  const title = useBlockName()(blocks, index);
  const item = items[index];
  const idPrefix = `${id}-${index}`;
  const fields = fieldsOf(spec, item).filter((f) => f.key !== "kind" && f.key !== "col");
  // Only the blocks of a blank section have a look of their own.
  const content = spec.kinds ? fields.filter((f) => !isDesign(f)) : fields;
  const designed = content.length < fields.length;
  const set = (next: FieldValues, key?: string) => onChange(items.map((it, i) => (i === index ? withoutDefaults(fields, next, !!spec.kinds) : it)), key);
  // Side by side on a computer, under each other on phones: there it has the whole width.
  const row = items[groupsOver(items, index)[0] ?? -1], stacked = row?.flow === "beside" && row.flowPhone !== "beside";
  const isGroup = item.kind === "group", copy = duplicateItem(held, index), rest = removeItem(held, index);
  return (
    <Shell title={spec.kinds && !item.ownName ? t(`choices.kind.${item.kind as BlockKind}`) : title} hint={item.hide === "yes" ? `${owner}. ${t("choices.hide.yes")}` : owner} closes={closes}
      // Back to the group it is in, else to the section.
      onBack={() => onPick(groupsOver(items, index)[0] ?? null)} naming={naming ? <BlockNameInput ref={nameField} blocks={blocks} index={index} onDone={() => setNaming(false)} /> : undefined}
      actions={canEdit && (designed ? (
        <DropdownMenu>
          <DropdownMenuTrigger render={<Button type="button" size="icon-sm" variant="ghost" aria-label={t("more")} title={t("more")} />}><Ellipsis /></DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-60" finalFocus={() => nameField.current ?? true}>
            <BlockMenuItems blocks={blocks} index={index} onRename={() => setNaming(true)}>
              <DropdownMenuItem onClick={() => copyBlockLook(item)}><Paintbrush />{t("copyLook")}</DropdownMenuItem>
              {copiedBlock && <DropdownMenuItem onClick={() => set(pasteLook(spec, item, copiedBlock))}><PaintRoller />{t("pasteLook")}</DropdownMenuItem>}
            </BlockMenuItems>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : (
        <Button type="button" size="icon-sm" variant="ghost" disabled={!copy} aria-label={t("duplicate")} title={t("duplicate")} onClick={() => putBlocks(blocks, copy)}><Copy /></Button>
      ))}
      footer={canEdit && <RemoveButton label={t("removeItem")} disabled={!rest} onClick={() => putBlocks(blocks, rest)} />}>
      {designed && content.length > 0 && <SettingsTabs of="block" />}
      {note}
      {designed && (tabs.block === "design" || !content.length) ? <BlockLook fields={fields} values={item} side={sideOfGroup(items, index)} stacked={stacked} idPrefix={idPrefix} onChange={set} /> : isGroup ? (
        <>
          {!listed && canEdit && <FieldGroup title={t("blocks")}><AddToGroup blocks={blocks} index={index} /></FieldGroup>}
          <FieldGroup><GroupFields values={item} idPrefix={idPrefix} linkOff={!!item.link && groupLink(items, index) === null} onChange={set} /></FieldGroup>
        </>
      ) : (
        <FieldGroup>
          {item.kind === "tabs" ? <TabsFields fields={content} values={item} idPrefix={idPrefix} onChange={set} />
            : <SpecFields fields={content} values={item} idPrefix={idPrefix} tucked={!!spec.kinds} names={spec === SECTION_SPECS.trust_badges.items ? KIND_NAMES.icon : KIND_NAMES[item.kind as BlockKind]} onChange={set} />}
          {item.kind === "social" && <p className="text-xs text-muted-foreground">{t("socialHint")}</p>}
          {item.kind === "reviews" && <p className="text-xs text-muted-foreground">{t("reviewsHint")}</p>}
          {item.kind === "copyright" && <p className="text-xs text-muted-foreground">{t("copyrightHint")}</p>}
          {(item.kind === "details" || item.kind === "hours") && <p className="text-xs text-muted-foreground">{t("footerDataHint")}</p>}
        </FieldGroup>
      )}
    </Shell>
  );
}

// ---------------------------------------------------------------------------
// Header and footer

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
        <StyleChoice name="headerStick" />
        <StyleChoice name="headerOver" />
        {doc.theme.style?.headerOver === "first" && <p className="text-xs text-muted-foreground">{t("headerOverHint")}</p>}
        <HeaderDesign />
      </FieldGroup>
      <FieldGroup title={t("announcementTitle")}>
        <Field id="theme-announcement" label={ts("announcement")} hint={t("announcementHint")}>
          <Input id="theme-announcement" disabled={!canEdit} maxLength={SHOP_TEXT_LIMITS.announcement} value={doc.theme.announcement ?? ""} placeholder={ts("announcementPlaceholder")}
            onChange={(e) => setTheme({ announcement: e.target.value || null }, "theme-announcement")} />
        </Field>
        <SeveralTexts />
      </FieldGroup>
      <FieldGroup title={t("menuTitle")}>
        <p className="text-xs text-muted-foreground">{t("menuHint")}</p>
        <MenuLinks nested links={doc.menu} max={SHOP_CONTENT_LIMITS.menu} idPrefix="menu" onChange={(menu, key) => update({ menu }, key)} />
      </FieldGroup>
    </Shell>
  );
}

/** The accounts most shops have; the others are behind "More options" until they are filled in. */
const FIRST_SOCIAL = 3;

function FooterInspector({ onBack }: { onBack?: () => void }) {
  const t = useTranslations("Commerce.storeEditor");
  const ts = useTranslations("Commerce.storeSite");
  const tp = useTranslations("ShopPublic");
  const { doc, update, setTheme, canEdit } = useBuilder();
  const { footer } = doc;
  const contact = (key: keyof typeof footer.contact, value: string) => update({ footer: { ...footer, contact: { ...footer.contact, [key]: value || null } } }, `contact-${key}`);
  // Picked once: a field that moved out of "More options" at its first letter would lose the cursor.
  const [socialFirst] = useState(() => SOCIAL_KEYS.filter((key, i) => i < FIRST_SOCIAL || doc.theme.social[key]));
  const socialRest = SOCIAL_KEYS.filter((key) => !socialFirst.includes(key));
  const socialField = (key: keyof ShopSocial) => (
    <Field key={key} id={`social-${key}`} label={ts(`social.${key}`)}>
      <Input id={`social-${key}`} inputMode="url" disabled={!canEdit} placeholder="https://" value={doc.theme.social[key] ?? ""}
        onChange={(e) => setTheme({ social: { ...doc.theme.social, [key]: e.target.value || null } }, `social-${key}`)} />
    </Field>
  );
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
        <MenuLinks links={footer.links} max={SHOP_CONTENT_LIMITS.footerLinks} idPrefix="footer" onChange={(links, key) => update({ footer: { ...footer, links } }, key)} />
      </FieldGroup>
      <FooterMore />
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
        {socialFirst.map(socialField)}
        {socialRest.length > 0 && <MoreOptions>{socialRest.map(socialField)}</MoreOptions>}
      </FieldGroup>
    </Shell>
  );
}

// ---------------------------------------------------------------------------
// Module

function ModuleInspector({ id, onBack }: { id: ShopModuleId; onBack?: () => void }) {
  const t = useTranslations("Commerce.storeEditor");
  const { doc, page, update, canEdit, view } = useBuilder();
  const spec = MODULE_SPECS[id];
  const entry = moduleOf(doc.modules, id);
  const Icon = MODULE_ICON[id];
  const set = (patch: Partial<typeof entry>, key?: string) => update({ modules: { ...doc.modules, [id]: { ...entry, ...patch } } }, key);
  const { selection, select } = useBuilder();
  const name = t(`modules.${id}.name` as never);
  const item = selection?.kind === "module" && selection.item !== undefined && entry.items[selection.item] ? selection.item : null;
  const ofColors = id === "color_circles";
  const blocks: Blocks | null = spec.items ? {
    spec: spec.items, items: entry.items, id, active: item, add: ofColors ? t("ownColors.add") : undefined, empty: () => Object.fromEntries(spec.items!.fields.map((f) => [f.key, defaultOf(f)])), name: (n) => (t as unknown as CountedT)(`items.${id}`, { n }),
    onPick: (i) => select({ kind: "module", id, item: i ?? undefined }), onChange: (items, key) => set({ items }, key),
  } : null;
  if (blocks && item !== null) return <BlockInspector key={item} blocks={blocks} index={item} owner={name} closes={!onBack} />;
  return (
    <Shell title={name} hint={t(`modules.${id}.hint` as never)} onBack={onBack} actions={<Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />}>
      <FieldGroup>
        <label className="flex items-center justify-between gap-3 text-[13px] font-medium">
          {t("moduleOn")}
          <Switch checked={entry.on} disabled={!canEdit} aria-label={name} onCheckedChange={(on) => update(withModule(doc, page, id, on))} />
        </label>
        {id === "chat_button" && !view.preview.whatsappPhone && <p className="text-xs text-muted-foreground">{t("chatNeedsNumber")}</p>}
        {id === "welcome_popup" ? <PopupFields values={entry.settings} onChange={(settings, key) => set({ settings }, key)} /> : spec.fields.map((f) => (
          <SpecField key={f.key} field={f} values={entry.settings} idPrefix={id} hint={f.key === "option" ? t("ownColors.optionHint") : undefined} onChange={(settings, key) => set({ settings }, key)} />
        ))}
      </FieldGroup>
      {blocks && (
        <FieldGroup title={t(ofColors ? "ownColors.title" : "blocks")}>
          {ofColors && <p className="text-xs text-muted-foreground">{t("ownColors.hint")}</p>}
          <div className="-mx-2"><BlockOutline blocks={blocks} /></div>
        </FieldGroup>
      )}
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
