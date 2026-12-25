"use client";

/** Everything that can be done to a section: one list for the "..." of its settings and for the right click on the canvas. */
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { ArrowDownToLine, ArrowUpToLine, BookmarkPlus, ClipboardCopy, Copy, CopyPlus, Eye, EyeOff, Link2, Paintbrush, PaintRoller, PencilLine, SquareArrowRight, Unlink } from "lucide-react";
import { DropdownMenuItem, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger } from "@/components/ui/dropdown-menu";
import type { ShopSection } from "@/lib/commerce/shop-sections";
import { partText } from "./builder-block-menu";
import { useBuilder, usePageName, useSectionName, type SectionPage } from "./builder-context";
import { canLinkTo, pagesWith, sectionPages } from "./builder-links";
import { MAIN, mainPageOf, pageOfSection, placesOf } from "./builder-pages";
import { sendSection, sendTargets } from "./builder-send";

export function SectionMenuItems({ section, onRename }: { section: ShopSection; onRename: () => void }) {
  const t = useTranslations("Commerce.storeEditor");
  const { doc, setSection, placeSection, duplicateSection, copySection, keepSection, copiedLook, copyLook, pasteLook } = useBuilder();
  const name = useSectionName()(section);
  // On a page with a main part a section stands over it or under it.
  const main = mainPageOf(doc, pageOfSection(doc, section.id));
  const swap = () => { const places = placesOf(doc, pageOfSection(doc, section.id)); placeSection(section.id, section.above ? places[places.indexOf(MAIN) + 1] ?? null : MAIN); };
  return (
    <>
      <DropdownMenuItem onClick={onRename}><PencilLine />{t("rename")}</DropdownMenuItem>
      <DropdownMenuItem onClick={() => setSection(section.id, { hidden: !section.hidden })}>{section.hidden ? <Eye /> : <EyeOff />}{section.hidden ? t("show") : t("hide")}</DropdownMenuItem>
      {main && <DropdownMenuItem onClick={swap}>{section.above ? <ArrowDownToLine /> : <ArrowUpToLine />}{t(section.above ? "sectionBelow" : "sectionAbove", { part: t(`mainPart.${main}`) })}</DropdownMenuItem>}
      <DropdownMenuItem onClick={() => duplicateSection(section.id)}><Copy />{t("duplicate")}</DropdownMenuItem>
      <DropdownMenuItem onClick={() => copySection(section.id)}><ClipboardCopy />{t("copySection")}</DropdownMenuItem>
      <SendMenu section={section} move />
      <SendMenu section={section} />
      <LinkMenuItems section={section} />
      <DropdownMenuItem onClick={() => keepSection(section.id, section.name ?? partText(section.settings, ...section.items) ?? name)}><BookmarkPlus />{t("keepSection")}</DropdownMenuItem>
      <DropdownMenuItem onClick={() => copyLook(section.style)}><Paintbrush />{t("copyLook")}</DropdownMenuItem>
      {copiedLook && <DropdownMenuItem onClick={() => pasteLook(section.id)}><PaintRoller />{t("pasteLook")}</DropdownMenuItem>}
    </>
  );
}

/** Moves the section to another page, or puts a copy of its own there. */
function SendMenu({ section, move = false }: { section: ShopSection; move?: boolean }) {
  const t = useTranslations("Commerce.storeEditor");
  const { doc, update, setPage, select } = useBuilder();
  const pageName = usePageName();
  const pages = sendTargets(doc, section.id);
  if (!pages.length) return null;
  const send = (page: SectionPage) => {
    const sent = sendSection(doc, section.id, page, move);
    if (!sent || !update(sent.doc)) return;
    if (move) select(null);
    toast.success(t(move ? "sectionMove.moved" : "sectionMove.copied", { page: pageName(page) }), { action: { label: t("linked.open"), onClick: () => { setPage(page); select({ kind: "section", id: sent.id }); } } });
  };
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>{move ? <SquareArrowRight /> : <CopyPlus />}{t(move ? "sectionMove.moveTo" : "sectionMove.copyTo")}</DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="max-w-64">
        {pages.map((page) => {
          const room = !!sendSection(doc, section.id, page, move);
          return <DropdownMenuItem key={page} disabled={!room} onClick={() => send(page)}><span className="min-w-0 truncate">{pageName(page)}</span>{!room && <span className="ms-auto ps-3 text-muted-foreground">{t("linked.full")}</span>}</DropdownMenuItem>;
        })}
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

/** The lines that put a section on other pages too, and make this copy a section of its own again. */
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
              return <DropdownMenuItem key={page} disabled={!room} onClick={() => link(page)}><span className="min-w-0 truncate">{pageName(page)}</span>{!room && <span className="ms-auto ps-3 text-muted-foreground">{t("linked.full")}</span>}</DropdownMenuItem>;
            })}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      )}
      {on.length > 0 && <DropdownMenuItem onClick={() => setSection(section.id, { linked: undefined })}><Unlink />{t("linked.stop")}</DropdownMenuItem>}
    </>
  );
}
