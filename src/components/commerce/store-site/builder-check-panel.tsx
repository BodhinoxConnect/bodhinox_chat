"use client";

/** The list that comes up when "Publish" finds something worth a look. It stays beside the settings, so one thing after the other can be put right, and it never stands in the way of publishing. */
import { useEffect, useRef } from "react";
import { useTranslations } from "next-intl";
import { ChevronRight, CircleCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { isPageSlug } from "@/lib/commerce/shop-sections";
import { partText } from "./builder-block-menu";
import { CHECK_GROUPS, type Finding } from "./builder-check";
import { useBuilder, usePageName, useSectionName } from "./builder-context";
import { FieldGroup } from "./builder-fields";
import { PanelHeader } from "./builder-panels";

export function CheckPanel({ found, onOpen, onPublish, onClose }: { found: Finding[]; onOpen: (finding: Finding) => void; onPublish: () => void; onClose: () => void }) {
  const t = useTranslations("Commerce.storeEditor");
  const tp = useTranslations("ShopPublic");
  const { busy } = useBuilder();
  const sectionName = useSectionName(), pageName = usePageName();
  // The list came up instead of publishing: the focus goes to its title, so a screen reader says so.
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => { list.current?.parentElement?.querySelector<HTMLElement>("[data-panel-title]")?.focus({ preventScroll: true }); }, []);
  const nameOf = ({ section, selection, page, design }: Finding): string => {
    if (section) {
      const item = selection?.kind === "section" && selection.item !== undefined ? section.items[selection.item] : null;
      const words = item && ((item.ownName as string | null | undefined) ?? partText(item) ?? (section.type === "blocks" ? t(`choices.kind.${item.kind}` as never) : null));
      return words ? `${sectionName(section)}: ${words}` : sectionName(section);
    }
    if (design) return t(`ownDesign.groups.${design}`);
    if (selection?.kind === "module") return t(`modules.${selection.id}.name` as never);
    if (page && isPageSlug(page)) return tp(`pages.${page}`);
    return selection?.kind === "header" ? t("header") : selection?.kind === "footer" ? t("footer") : t("themeGroups.colors");
  };
  return (
    <>
      <PanelHeader title={t("check.title")} hint={found.length ? t("check.hint") : undefined} onBack={onClose} backLabel={t("backToList")} />
      <div ref={list} className="min-h-0 flex-1 overflow-y-auto">
        {!found.length && <p role="status" className="flex items-center gap-2 px-4 py-6 text-[13px]"><CircleCheck className="size-4 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden />{t("check.clear")}</p>}
        {CHECK_GROUPS.map((group) => {
          const mine = found.filter((f) => f.group === group);
          return mine.length > 0 && (
            <FieldGroup key={group} title={`${t(`check.groups.${group}`)} (${mine.length})`}>
              <ul className="-mx-2">
                {mine.map((finding, i) => {
                  const detail = [finding.why && t(`check.why.${finding.why}`), finding.section && finding.page && pageName(finding.page as never)].filter(Boolean).join(". ");
                  return (
                    <li key={i}>
                      <button type="button" onClick={() => onOpen(finding)} className="flex min-h-11 w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[13px] outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
                        <span className="min-w-0 flex-1">
                          <span className="line-clamp-2 font-medium [overflow-wrap:anywhere]">{nameOf(finding)}</span>
                          {detail && <span className="block text-xs text-muted-foreground [overflow-wrap:anywhere]">{detail}</span>}
                        </span>
                        <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                      </button>
                    </li>
                  );
                })}
              </ul>
            </FieldGroup>
          );
        })}
      </div>
      <div className="shrink-0 border-t border-border p-2"><Button type="button" className="w-full" disabled={!!busy} onClick={onPublish}>{t(found.length ? "check.anyway" : "publish")}</Button></div>
    </>
  );
}
