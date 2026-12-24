"use client";

/** The menu of a section or block on the canvas: a right click, Shift+F10 or the menu key. The same lines as in the outline and the settings. */
import { useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Paintbrush, PaintRoller, Trash2 } from "lucide-react";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator } from "@/components/ui/dropdown-menu";
import { allSections, SECTION_SPECS, type ShopSection } from "@/lib/commerce/shop-sections";
import { BlockMenuItems } from "./builder-block-menu";
import { BlockNameInput, SectionNameInput, useSectionBlocks } from "./builder-block-list";
import { pasteLook } from "./builder-blocks";
import { useBuilder } from "./builder-context";
import { SectionMenuItems } from "./builder-section-menu";

/** Where it opens, in the window, and for which section or block. */
export interface CanvasMenuAt { x: number; y: number; id: string; item?: number }

export function CanvasMenu({ at, onClose }: { at: CanvasMenuAt | null; onClose: () => void }) {
  const { doc } = useBuilder();
  const section = at ? allSections(doc).find((s) => s.id === at.id) : undefined;
  return section && at ? <Menu key={section.id} at={at} section={section} onClose={onClose} /> : null;
}

function Menu({ at, section, onClose }: { at: CanvasMenuAt; section: ShopSection; onClose: () => void }) {
  const t = useTranslations("Commerce.storeEditor");
  const { removeSection, copiedBlock, copyBlockLook } = useBuilder();
  const blocks = useSectionBlocks(section);
  const [naming, setNaming] = useState(false);
  // The menu closes after "Rename" is picked; the name field still has to come up.
  const renaming = useRef(false);
  const rename = () => { renaming.current = true; setNaming(true); };
  const item = blocks && at.item !== undefined && section.items[at.item] ? at.item : null;
  const spec = SECTION_SPECS[section.type].items;
  return (
    <>
      <DropdownMenu open={!naming} onOpenChange={(open) => { if (!open && !renaming.current) onClose(); }}>
        <DropdownMenuContent align="start" className="w-60" anchor={{ getBoundingClientRect: () => new DOMRect(at.x, at.y, 0, 0) }}>
          {blocks && item !== null ? (
            <BlockMenuItems blocks={blocks} index={item} onRename={rename}>
              {/* Only the blocks of a blank section have a look of their own. */}
              {spec?.kinds && (
                <>
                  <DropdownMenuItem onClick={() => copyBlockLook(section.items[item])}><Paintbrush />{t("copyLook")}</DropdownMenuItem>
                  {copiedBlock && <DropdownMenuItem onClick={() => blocks.onChange(section.items.map((it, i) => (i === item ? pasteLook(spec, it, copiedBlock) : it)))}><PaintRoller />{t("pasteLook")}</DropdownMenuItem>}
                </>
              )}
            </BlockMenuItems>
          ) : (
            <>
              <SectionMenuItems section={section} onRename={rename} />
              <DropdownMenuSeparator />
              <DropdownMenuItem variant="destructive" onClick={() => removeSection(section.id)}><Trash2 />{t("remove")}</DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      <Dialog open={naming} onOpenChange={(open) => { if (!open) onClose(); }}>
        <DialogContent>
          <DialogHeader><DialogTitle>{t("rename")}</DialogTitle></DialogHeader>
          <div className="flex">
            {blocks && item !== null ? <BlockNameInput blocks={blocks} index={item} onDone={onClose} /> : <SectionNameInput section={section} onDone={onClose} />}
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
