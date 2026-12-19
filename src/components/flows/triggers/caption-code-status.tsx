"use client";

/**
 * v2.4-d: whether a caption-code comment trigger has found its post. Loads the flow's bindings once when the form
 * opens and when the code changes (no polling): "Linked to a post on {date}" with a link to the post, otherwise
 * "Waiting for a post with #code", or the expired text once the code is older than CAPTION_CODE_WAIT_DAYS. Nothing for
 * a flow that is not saved yet. The trigger's index is not known here, so a binding is found by its code (random, so
 * one trigger's).
 */

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { authFetch } from "@/lib/auth/client";
import { CAPTION_CODE_WAIT_DAYS } from "@/lib/flows/types";

interface Binding { triggerIndex: number; code: string; mediaId: string; permalink: string | null; boundAt: string }

const help = "text-muted-foreground mt-1 text-xs";

export function CaptionCodeStatus({ flowId, code, codeAfter }: { flowId: string | null; code: string; codeAfter?: string }) {
  const t = useTranslations("Flows.triggers.igComment");
  // The bindings and when they were read (the expiry is judged at that moment, not on every render).
  const [loaded, setLoaded] = useState<{ bindings: Binding[]; at: number } | null>(null);
  useEffect(() => {
    if (!flowId) return;
    let cancelled = false;
    authFetch(`/api/instagram/flows/${encodeURIComponent(flowId)}/caption-code`, { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((json: { bindings?: Binding[] } | null) => {
        if (!cancelled) setLoaded({ bindings: Array.isArray(json?.bindings) ? json.bindings : [], at: Date.now() });
      })
      .catch(() => { if (!cancelled) setLoaded({ bindings: [], at: Date.now() }); });
    return () => { cancelled = true; };
  }, [flowId, code]);
  if (!flowId || loaded === null) return null;
  const tag = `#${code}`;
  const binding = loaded.bindings.find((b) => b.code === code);
  if (binding) {
    return (
      <p className={help} role="status">
        {t("captionCodeLinked", { date: new Date(binding.boundAt).toLocaleDateString() })}
        {binding.permalink && (
          <>
            {" "}
            <a href={binding.permalink} target="_blank" rel="noopener noreferrer" className="text-primary underline-offset-2 hover:underline">
              {t("viewPost")}
            </a>
          </>
        )}
      </p>
    );
  }
  const chosen = codeAfter ? Date.parse(codeAfter) : NaN;
  const expired = Number.isFinite(chosen) && loaded.at - chosen > CAPTION_CODE_WAIT_DAYS * 24 * 60 * 60 * 1000;
  return (
    <p className={expired ? "mt-1 text-xs text-amber-600 dark:text-amber-400" : help} role="status">
      {expired ? t("captionCodeExpired", { code: tag }) : t("captionCodeWaiting", { code: tag })}
    </p>
  );
}
