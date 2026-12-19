"use client";

/**
 * v2.4-i: extra wordings of one DM (send_message, ig_private_reply). The step's own text is wording 1;
 * up to 4 more go in `alt_texts`, and each send uses the next one in turn. Hidden unless the build switch
 * NEXT_PUBLIC_DM_VARIATIONS_ENABLED is "true".
 */

import { X } from "lucide-react";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { dmVariationsPublicEnabled } from "@/lib/flows/dm-variations-flag";
import { MAX_ALT_TEXTS } from "@/lib/flows/wording-rules";
import type { BuilderNode } from "../shared";
import { TextRow } from "./fields";
import { AddRowButton, MessageBubble } from "./message-bubble";

export function WordingsField({ value, onChange, maxLength, bytes = false, variables }: {
  value?: string[];
  onChange: (next: string[]) => void;
  maxLength: number;
  bytes?: boolean;
  variables?: { nodes: readonly BuilderNode[]; currentKey?: string };
}) {
  const t = useTranslations("Flows.builder.form");
  if (!dmVariationsPublicEnabled()) return null;
  const alts = Array.isArray(value) ? value : [];
  const set = (i: number, text: string) => onChange(alts.map((a, j) => (j === i ? text : a)));
  return (
    <div className="space-y-2">
      <p className="text-muted-foreground text-xs">{t("wordingsHint")}</p>
      {alts.length > 0 && (
        <div className="space-y-2">
          {alts.map((alt, i) => (
            <div key={i} className="flex items-start gap-1.5">
              <div className="min-w-0 flex-1">
                <TextRow label={t("wordingN", { n: i + 2 })} value={alt} onChange={(v) => set(i, v)} rows={2}
                  maxLength={maxLength} bytes={bytes} variables={variables} />
              </div>
              <Button type="button" variant="ghost" size="icon-sm" className="mt-5" aria-label={t("removeWording")}
                onClick={() => onChange(alts.filter((_, j) => j !== i))}>
                <X className="h-3.5 w-3.5" />
              </Button>
            </div>
          ))}
        </div>
      )}
      <MessageBubble>
        <AddRowButton label={t("addWording")} disabled={alts.length >= MAX_ALT_TEXTS}
          onClick={() => { if (alts.length < MAX_ALT_TEXTS) onChange([...alts, ""]); }} />
      </MessageBubble>
    </div>
  );
}
