"use client";

/** The festival looks on the "Ready-made" shelf of the section picker: each card adds its sections together. */
import { useMemo } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { FESTIVE_IDS, festiveSections, type FestiveId } from "@/lib/commerce/shop-festive-sections";
import type { ReadyT } from "@/lib/commerce/shop-ready-sections";
import { useBuilder } from "./builder-context";
import { newId, sectionLimit } from "./builder-pages";
import { ScaledSection, type useShopPreview } from "./store-preview";

/** The looks whose name has the words searched for. */
export function useFestiveLooks(shown: boolean, has: (words: string) => boolean): FestiveId[] {
  const tr = useTranslations("Commerce.storeReady") as unknown as ReadyT;
  return shown ? FESTIVE_IDS.filter((id) => has(`${tr(`festive.${id}.name`)} ${tr("festive.title")}`)) : [];
}

export function FestiveLooks({ looks, preview, at, above, onClose }: {
  looks: readonly FestiveId[]; preview: ReturnType<typeof useShopPreview>; at: number; above?: boolean; onClose: () => void;
}) {
  const t = useTranslations("Commerce.storeEditor");
  const tr = useTranslations("Commerce.storeReady") as unknown as ReadyT;
  const { doc, sections, sectionPage, insertSection } = useBuilder();
  const drawn = useMemo(() => Object.fromEntries(FESTIVE_IDS.map((id) => {
    let n = 0;
    return [id, festiveSections(id, tr, () => `${id.toLowerCase().slice(0, 9)}00${n++}`)];
  })), [tr]);
  if (!looks.length) return null;
  return (
    <section>
      <h3 className="pb-2 pt-4 text-[13px] font-semibold">{tr("festive.title")}</h3>
      <ul className="space-y-3">
        {looks.map((id) => {
          const name = tr(`festive.${id}.name`);
          const add = () => {
            const made = festiveSections(id, tr, newId);
            // All of a look or none of it.
            if (sections.length + made.length > sectionLimit(sectionPage)) { toast.error(t("tooManyHere", { max: sectionLimit(sectionPage) })); return; }
            made.forEach((section, i) => insertSection({ ...section, name: name.slice(0, 40).trim() }, at + i, above, `festive-${made[0].id}`));
            onClose();
          };
          return (
            <li key={id} className="group relative overflow-hidden rounded-xl border border-border bg-card transition-colors hover:border-primary">
              <ScaledSection className="max-h-52">{() => <>{drawn[id].map((section) => <div key={section.id}>{preview.drawSection(doc, section, true)}</div>)}</>}</ScaledSection>
              <div className="flex min-h-10 items-center border-t border-border px-3 py-1">
                <span className="min-w-0 flex-1 truncate text-[13px] font-medium" title={name}>{name}</span>
              </div>
              {/* Over the card, not around it: the picture inside has buttons of its own. */}
              <button type="button" aria-label={t("library.add", { name })} onClick={add} className="absolute inset-0 rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring" />
            </li>
          );
        })}
      </ul>
    </section>
  );
}
