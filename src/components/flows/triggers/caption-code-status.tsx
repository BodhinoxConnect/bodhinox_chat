"use client";

/**
 * v2.4-d: a caption-code comment trigger: its code (`children`: the code with its buttons and help), and whether it has
 * found its post. Loads the flow's bindings once when the form
 * opens and when the code changes (no polling): "Linked to a post on {date}" with a link to the post, otherwise
 * "Waiting for a post with #code", or the expired text once the code is older than CAPTION_CODE_WAIT_DAYS. Nothing for
 * a flow that is not saved yet. The trigger's index is not known here, so a binding is found by its code (random, so
 * one trigger's).
 *
 * v3.3-e: while the workspace may post, the answer also has `posts`, the posts made here that the automation is attached to.
 * Then the line names that post and the code is left out, as nobody has to type it.
 */

import { useEffect, useState, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { authFetch } from "@/lib/auth/client";
import { useWorkspaceTime } from "@/hooks/use-workspace-time";
import { CAPTION_CODE_WAIT_DAYS } from "@/lib/flows/types";

interface Binding { triggerIndex: number; code: string; mediaId: string; permalink: string | null; boundAt: string }
interface WaitingPost { code: string; status: string; scheduledAt: string | null }

const help = "text-muted-foreground mt-1 text-xs";

export function CaptionCodeStatus({ flowId, code, codeAfter, enabled, children }: {
  flowId: string | null; code: string; codeAfter?: string;
  /** Codes in captions are on. Off, only a post made here can be waited for. */
  enabled: boolean;
  children: ReactNode;
}) {
  const t = useTranslations("Flows.triggers.igComment");
  const { formatDate } = useWorkspaceTime();
  // The bindings and when they were read (the expiry is judged at that moment, not on every render).
  const [loaded, setLoaded] = useState<{ bindings: Binding[]; posts?: WaitingPost[]; at: number } | null>(null);
  useEffect(() => {
    if (!flowId) return;
    let cancelled = false;
    authFetch(`/api/instagram/flows/${encodeURIComponent(flowId)}/caption-code`, { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((json: { bindings?: Binding[]; posts?: WaitingPost[] } | null) => {
        if (!cancelled) setLoaded({ bindings: Array.isArray(json?.bindings) ? json.bindings : [], posts: json?.posts, at: Date.now() });
      })
      .catch(() => { if (!cancelled) setLoaded({ bindings: [], at: Date.now() }); });
    return () => { cancelled = true; };
  }, [flowId, code]);
  if (!code) return children;
  const off = <p className="text-xs text-amber-600 dark:text-amber-400" role="status">{t("captionCodeOff")}</p>;
  if (!flowId || loaded === null) return <>{children}{!flowId && !enabled && off}</>;
  const tag = `#${code}`;
  const binding = loaded.bindings.find((b) => b.code === code);
  const post = loaded.posts?.find((p) => p.code === code);
  if (!binding && post && post.status !== "published") {
    return <p className="text-sm" role="status">{post.scheduledAt ? t("waitsForScheduled", { date: formatDate(post.scheduledAt) }) : t("waitsForDraft")}</p>;
  }
  if (binding) {
    return (
      <>{!post && children}<p className={help} role="status">
        {t("captionCodeLinked", { date: new Date(binding.boundAt).toLocaleDateString() })}
        {binding.permalink && (
          <>
            {" "}
            <a href={binding.permalink} target="_blank" rel="noopener noreferrer" className="text-primary underline-offset-2 hover:underline">
              {t("viewPost")}
            </a>
          </>
        )}
      </p></>
    );
  }
  const chosen = codeAfter ? Date.parse(codeAfter) : NaN;
  const expired = Number.isFinite(chosen) && loaded.at - chosen > CAPTION_CODE_WAIT_DAYS * 24 * 60 * 60 * 1000;
  // Without codes in captions the code is of no use to anybody: a post made here is chosen on that post.
  if (loaded.posts && (!enabled || expired)) return <p className="text-sm" role="status">{t("waitsForPost")}</p>;
  if (!enabled) return <>{children}{off}</>;
  return (
    <>{children}<p className={expired ? "mt-1 text-xs text-amber-600 dark:text-amber-400" : help} role="status">
      {expired ? t("captionCodeExpired", { code: tag }) : t("captionCodeWaiting", { code: tag })}
    </p></>
  );
}
