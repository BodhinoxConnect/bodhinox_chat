"use client";

/** What the owner should know about saving, under the top bar: a newer draft from someone else, another shop, an old version, saving that stopped, or changes found from last time. One at a time. */
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { useBuilder } from "./builder-context";

export function SaveNotice() {
  const t = useTranslations("Commerce.storeEditor");
  const { trouble, held, busy, found, openNewer, tryAgain, restoreCopy, dropCopy } = useBuilder();
  const notice = trouble?.kind === "conflict" ? { text: t("conflictNote"), actions: <Button type="button" size="sm" variant="outline" disabled={!!busy} onClick={() => void openNewer()}>{t("openNewer")}</Button> }
    : trouble?.kind === "other" || trouble?.kind === "stopped" ? {
      text: t(trouble.kind === "other" ? "otherShop" : "saveStopped"), actions: <Button type="button" size="sm" variant="outline" disabled={!!busy} onClick={tryAgain}>{t("tryAgain")}</Button>,
    }
    : held ? { text: t("heldNote"), actions: null }
    : found ? {
      text: t(found.newer ? "foundCopyNewer" : "foundCopy"),
      actions: <>
        <Button type="button" size="sm" variant="outline" disabled={!!busy} onClick={restoreCopy}>{t("restoreCopy")}</Button>
        <Button type="button" size="sm" variant="ghost" onClick={dropCopy}>{t("discardCopy")}</Button>
      </>,
    } : null;
  if (!notice) return null;
  return (
    <div role="alert" className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-border bg-amber-500/10 px-3 py-2">
      <p className="min-w-0 flex-1 basis-60 text-[13px]">{notice.text}</p>
      <div className="flex flex-wrap items-center gap-1.5">{notice.actions}</div>
    </div>
  );
}
