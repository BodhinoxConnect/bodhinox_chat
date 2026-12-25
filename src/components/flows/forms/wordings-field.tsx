"use client";

/**
 * v2.4-i: extra wordings of one DM (send_message, ig_private_reply). The step's own text is wording 1;
 * up to 4 more go in `alt_texts`, and each send uses the next one in turn. Hidden unless the build switch
 * NEXT_PUBLIC_DM_VARIATIONS_ENABLED is "true". left-c: under the hint, how often each wording was sent and
 * answered (GET /api/flows/[id]/wording-stats); nothing shows until there are counts.
 */

import { useEffect, useState } from "react";

import { X } from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { authFetch } from "@/lib/auth/client";
import { dmVariationsPublicEnabled } from "@/lib/flows/dm-variations-flag";
import { MAX_ALT_TEXTS } from "@/lib/flows/wording-rules";
import type { WordingStat } from "@/lib/flows/wordings";
import { useOptionalFlowEditor } from "../flow-editor-state";
import type { BuilderNode } from "../shared";
import { TextRow } from "./fields";
import { AddRowButton, MessageBubble } from "./message-bubble";

interface WordingsProps {
  value?: string[];
  onChange: (next: string[]) => void;
  maxLength: number;
  bytes?: boolean;
  variables?: { nodes: readonly BuilderNode[]; currentKey?: string };
}

/** The field with this step's counts, read once each time a flow's step form opens. */
export function WordingsFieldWithStats({ nodeKey, ...props }: WordingsProps & { nodeKey: string }) {
  const flowId = useOptionalFlowEditor()?.flow.id;
  const [stats, setStats] = useState<Record<string, WordingStat[]> | null>(null);
  useEffect(() => {
    if (!flowId || !dmVariationsPublicEnabled()) return;
    let live = true;
    authFetch(`/api/flows/${encodeURIComponent(flowId)}/wording-stats`, { cache: "no-store" })
      .then(async (res) => (res.ok ? ((await res.json()) as { stats?: Record<string, WordingStat[]> }).stats ?? null : null))
      // The counts are an extra: the field works without them.
      .catch(() => null)
      .then((result) => { if (live) setStats(result); });
    return () => { live = false; };
  }, [flowId]);
  return <WordingsField {...props} stats={stats?.[nodeKey]} />;
}

/** "Wording N: sent X, replies Y (Z%)" for each wording the step has now. */
export function WordingStatsList({ stats, wordings }: { stats: readonly WordingStat[]; wordings: number }) {
  const t = useTranslations("Flows.builder.form");
  const format = useFormatter();
  const byIndex = new Map(stats.map((s) => [s.index, s]));
  return (
    <div data-testid="wording-stats" className="text-muted-foreground space-y-0.5 text-xs">
      <ul className="space-y-0.5">
        {Array.from({ length: wordings }, (_, index) => {
          const { sends, replies } = byIndex.get(index) ?? { sends: 0, replies: 0 };
          const rate = format.number(sends ? Math.min(1, replies / sends) : 0, { style: "percent", maximumFractionDigits: 0 });
          return <li key={index}>{t("wordingStat", { n: index + 1, sends, replies, rate })}</li>;
        })}
      </ul>
      <p className="text-[11px]">{t("wordingStatsHint")}</p>
    </div>
  );
}

export function WordingsField({ value, onChange, maxLength, bytes = false, variables, stats }: WordingsProps & { stats?: readonly WordingStat[] }) {
  const t = useTranslations("Flows.builder.form");
  if (!dmVariationsPublicEnabled()) return null;
  const alts = Array.isArray(value) ? value : [];
  const set = (i: number, text: string) => onChange(alts.map((a, j) => (j === i ? text : a)));
  return (
    <div className="space-y-2">
      <p className="text-muted-foreground text-xs">{t("wordingsHint")}</p>
      {!!stats?.length && alts.length > 0 && <WordingStatsList stats={stats} wordings={alts.length + 1} />}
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
