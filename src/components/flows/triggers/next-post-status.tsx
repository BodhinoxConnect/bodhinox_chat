"use client";

/**
 * Backlog 270 (IG_COMMENT_SELLING_ENABLED): under "Your next post", the automation's number in the line for the account's new
 * posts, or the post it got. Loaded when the form opens, when the choice is made again and when the flow goes live or stops
 * (no polling). Read from the published version: a choice not live yet has no place. Nothing while loading or on failure.
 */

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { authFetch } from "@/lib/auth/client";
import { useWorkspaceTime } from "@/hooks/use-workspace-time";
import type { NextPostView } from "@/lib/instagram/next-posts";

/** `trigger` undefined: this choice is not published. */
export function NextPostLine({ trigger, formatDate, onRestart }: {
  trigger: NextPostView | undefined; formatDate: (at: string) => string;
  /** Chooses "your next post" again. */
  onRestart: () => void;
}) {
  const t = useTranslations("Flows.triggers.igComment");
  const post = trigger?.post;
  const line = (
    <p className="text-muted-foreground mt-1 text-xs" role="status">
      {post ? (post.boundAt ? t("captionCodeLinked", { date: formatDate(post.boundAt) }) : t("nextLinked"))
        : !trigger?.place ? t("nextNotLive") : trigger.place === 1 ? t("nextFirst") : t("nextPlace", { place: trigger.place })}
      {post?.permalink && (
        <>
          {" "}
          <a href={post.permalink} target="_blank" rel="noopener noreferrer" className="text-primary underline-offset-2 hover:underline">{t("viewPost")}</a>
        </>
      )}
    </p>
  );
  return !post ? line : (
    <div className="flex flex-wrap items-center gap-x-2">
      {line}
      <Button type="button" variant="outline" size="sm" className="mt-1" onClick={onRestart}>{t("nextAgain")}</Button>
    </div>
  );
}

export function NextPostStatus({ flowId, nextAfter, version, onRestart }: {
  flowId: string; nextAfter: string;
  /** Changes when the flow is published, paused or resumed. */
  version: string;
  onRestart: () => void;
}) {
  const { formatDate } = useWorkspaceTime();
  const [triggers, setTriggers] = useState<NextPostView[] | null>(null);
  useEffect(() => {
    let cancelled = false;
    authFetch(`/api/instagram/flows/${encodeURIComponent(flowId)}/next-post`, { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((json: { triggers?: NextPostView[] } | null) => { if (!cancelled) setTriggers(Array.isArray(json?.triggers) ? json.triggers : null); })
      .catch(() => { if (!cancelled) setTriggers(null); });
    return () => { cancelled = true; };
  }, [flowId, nextAfter, version]);
  if (!triggers) return null;
  return <NextPostLine onRestart={onRestart} formatDate={formatDate} trigger={triggers.find((x) => Date.parse(x.nextAfter) === Date.parse(nextAfter))} />;
}
