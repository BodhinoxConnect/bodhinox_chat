"use client";

import { useTranslations } from "next-intl";

import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { stillLoading, useUserTags } from "./use-pickers";

/** One of the workspace's tags, by name. Without any it is switched off and says where to add them; never a box for an id. */
export function TagSelect({ id, value, onChange }: { id: string; value: string; onChange: (tagId: string) => void }) {
  const t = useTranslations("Flows.triggers.tagAdded");
  const tf = useTranslations("Flows.builder.form");
  const tags = useUserTags();
  const loading = stillLoading(tags), gone = !!value && !tags.some((tag) => tag.id === value);
  const empty = loading ? t("loading") : tags.length ? tf("pickTag") : t("none");
  return (
    <Select value={value} onValueChange={(v) => onChange(v ?? "")} disabled={!tags.length}>
      {/* Switched off it is a sentence to read: whole, in as many lines as it needs. */}
      <SelectTrigger id={id} className={cn("bg-muted max-w-full", !tags.length && "h-auto! whitespace-normal disabled:opacity-100 *:data-[slot=select-value]:whitespace-normal!")}>
        <SelectValue placeholder={empty}>{(v: string) => (!v || loading ? empty : tags.find((tag) => tag.id === v)?.name ?? t("missing"))}</SelectValue>
      </SelectTrigger>
      <SelectContent>
        {tags.map((tag) => <SelectItem key={tag.id} value={tag.id}>{tag.name}</SelectItem>)}
        {gone && <SelectItem value={value}>{t("missing")}</SelectItem>}
      </SelectContent>
    </Select>
  );
}
