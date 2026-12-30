"use client";

/**
 * "Suggest keywords" of a comment trigger (v3.3-a, IG_COMMENT_MATCH_V2_ENABLED; admins and owners): the words several
 * people used in the newest comments of one chosen post, each a button that adds it to the first list. Asked only when
 * the button is pressed. The parent gives a new `key` for another post, so an answer never belongs to an older one.
 */

import { useState } from "react";
import { Check, Loader2, Plus } from "lucide-react";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { authFetch } from "@/lib/auth/client";
import { IG_TRIGGER_LIMITS } from "@/lib/flows/types";

/** The text under Flows.triggers.igComment that says what went wrong. */
export type SuggestProblem = "suggestWait" | "suggestReconnect" | "suggestBadPost" | "suggestFailed";
export type SuggestResult = { words: string[]; comments: number } | { problem: SuggestProblem };

const PROBLEMS: Record<number, SuggestProblem> = { 400: "suggestBadPost", 404: "suggestBadPost", 409: "suggestReconnect", 429: "suggestWait" };

export async function askKeywordSuggestions(accountId: string, mediaId: string, fetcher: typeof authFetch = authFetch): Promise<SuggestResult> {
  try {
    const res = await fetcher(`/api/instagram/accounts/${encodeURIComponent(accountId)}/keyword-suggestions`, {
      method: "POST",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mediaId }),
    });
    if (!res.ok) return { problem: PROBLEMS[res.status] ?? "suggestFailed" };
    const json = (await res.json()) as { words?: unknown; comments?: unknown } | null;
    if (!Array.isArray(json?.words) || typeof json.comments !== "number") return { problem: "suggestFailed" };
    return { words: json.words.filter((word): word is string => typeof word === "string"), comments: json.comments };
  } catch {
    return { problem: "suggestFailed" };
  }
}

/** The answer: the words to add, or why there are none. A word in the list stays, marked, so the keyboard keeps its place. */
export function SuggestedWords({ result, keywords, onAdd }: { result: SuggestResult; keywords: readonly string[]; onAdd: (word: string) => void }) {
  const t = useTranslations("Flows.triggers.igComment");
  if ("problem" in result) return <p role="alert" className="text-destructive mt-1 text-xs">{t(result.problem)}</p>;
  const used = new Set(keywords.map((k) => k.toLowerCase()));
  const full = keywords.length >= IG_TRIGGER_LIMITS.keywords;
  return (
    <>
      <p role="status" className="text-muted-foreground mt-1 text-xs">{t(result.words.length ? "suggestFound" : "suggestEmpty", { count: result.comments })}</p>
      {result.words.length > 0 && (
        <div className="mt-1.5 flex flex-wrap gap-1.5">
          {result.words.map((word) => {
            const added = used.has(word.toLowerCase());
            return (
              <Button key={word} type="button" variant="outline" size="sm" className="max-w-full aria-disabled:opacity-60"
                aria-label={t(added ? "suggestAdded" : "suggestAdd", { word })} aria-disabled={added || full}
                onClick={() => { if (!added && !full) onAdd(word); }}>
                {added ? <Check className="size-3.5" aria-hidden /> : <Plus className="size-3.5" aria-hidden />}
                <span className="truncate">{word}</span>
              </Button>
            );
          })}
        </div>
      )}
    </>
  );
}

export function KeywordSuggestions({ accountId, mediaId, several, keywords, onAdd }: {
  accountId: string | null;
  /** The post to read: the one chosen last, or null when none is chosen. */
  mediaId: string | null;
  /** More than one post is chosen, so the help says which one is read. */
  several: boolean;
  keywords: readonly string[];
  onAdd: (word: string) => void;
}) {
  const t = useTranslations("Flows.triggers.igComment");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<SuggestResult | null>(null);
  const ready = accountId !== null && mediaId !== null;
  const ask = async () => {
    if (!accountId || !mediaId || busy) return;
    setBusy(true);
    setResult(null);
    setResult(await askKeywordSuggestions(accountId, mediaId));
    setBusy(false);
  };
  return (
    <div>
      <Button type="button" variant="outline" size="sm" disabled={!ready} aria-disabled={busy || undefined} aria-describedby="trigger-suggest-help"
        onClick={() => void ask()}>
        {busy && <Loader2 className="size-3.5 animate-spin" aria-hidden />}{t(busy ? "suggestBusy" : "suggest")}
      </Button>
      <p id="trigger-suggest-help" className="text-muted-foreground mt-1 text-[10px]">
        {t(!ready ? "suggestPickPost" : several ? "suggestLastPost" : "suggestHelp")}
      </p>
      {busy && <span role="status" className="sr-only">{t("suggestBusy")}</span>}
      {result && <SuggestedWords result={result} keywords={keywords} onAdd={onAdd} />}
    </div>
  );
}
