"use client";

import { useCallback, useEffect, useState } from "react";

import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { InlineError } from "@/components/ui/inline-error";

type Answer = { ok: boolean; status: number };

/** No answer, or the server's own trouble. A refusal (not on the plan, not allowed) is not a failure: those cards stay hidden. */
export const loadFailed = (answer: Answer | null) => answer === null || (!answer.ok && (answer.status >= 500 || answer.status === 429));

/** Loads a settings card on mount. `run` keeps the result and returns the answer; it must be stable (useCallback). */
export function useCardLoad(run: () => Promise<Answer>) {
  const [failed, setFailed] = useState(false);
  const load = useCallback(async () => setFailed(loadFailed(await run().catch(() => null))), [run]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- load on mount, as the other settings panels do
    void load();
  }, [load]);
  return { failed, load };
}

/** In place of a card that did not load, so it never just goes missing. */
export function LoadFailedCard({ title, onRetry }: { title: string; onRetry: () => void }) {
  return (
    <Card>
      <CardHeader><CardTitle>{title}</CardTitle></CardHeader>
      <CardContent><InlineError onRetry={onRetry} className="py-4" /></CardContent>
    </Card>
  );
}
