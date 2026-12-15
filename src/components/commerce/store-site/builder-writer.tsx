"use client";

/** "Write my shop": the owner describes the business, the AI store writer picks a theme and writes the texts, and they land in the open draft. */
import { useEffect, useId, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Loader2, Sparkles } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { STORE_IDEA_LIMITS, type StoreWriting } from "@/lib/ai/store-writer-limits";
import { authFetch } from "@/lib/auth/client";
import type { ShopThemeT } from "@/lib/commerce/shop-theme-library";
import { applyWriting } from "@/lib/commerce/shop-writer-draft";
import { useBuilder } from "./builder-context";

const KNOWN = ["ai_not_configured", "invalid"];

export function StoreWriterDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const t = useTranslations("Commerce.storeEditor.writer");
  const themes = useTranslations("Commerce.storeThemes") as unknown as ShopThemeT;
  const { doc, update, undo, select, setPage } = useBuilder();
  const id = useId();
  // The undo offered after writing must be the one that knows this step.
  const back = useRef(undo);
  useEffect(() => { back.current = undo; }, [undo]);
  const [idea, setIdea] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const write = async () => {
    setBusy(true);
    setProblem(null);
    const res = await authFetch("/api/commerce/store-site/writer", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idea }),
    }).catch(() => null);
    const data = (await res?.json().catch(() => ({}))) as { writing?: StoreWriting; code?: string } | undefined;
    setBusy(false);
    if (!res?.ok || !data?.writing) {
      const code = data?.code ?? "";
      setProblem(t(`errors.${KNOWN.includes(code) ? code : res?.status === 402 || res?.status === 429 ? "limit" : "generic"}` as never));
      return;
    }
    update(applyWriting(doc, data.writing, themes));
    select(null);
    setPage("home");
    onOpenChange(false);
    toast.success(t("done"), { action: { label: t("undo"), onClick: () => back.current() } });
  };

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!busy) onOpenChange(next); }}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t("title")}</DialogTitle>
          <DialogDescription>{t("description")}</DialogDescription>
        </DialogHeader>
        <div className="space-y-2">
          <Label htmlFor={id}>{t("idea")}</Label>
          <Textarea id={id} rows={5} value={idea} maxLength={STORE_IDEA_LIMITS.max} disabled={busy} placeholder={t("placeholder")} onChange={(e) => setIdea(e.target.value)} />
          <p className="text-xs text-muted-foreground">{t("hint")}</p>
          {problem && <p role="alert" className="text-sm text-destructive">{problem}</p>}
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={busy} onClick={() => onOpenChange(false)}>{t("cancel")}</Button>
          <Button type="button" disabled={busy || idea.trim().length < STORE_IDEA_LIMITS.min} onClick={() => void write()}>
            {busy ? <Loader2 className="animate-spin" /> : <Sparkles />}{busy ? t("writing") : t("write")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
