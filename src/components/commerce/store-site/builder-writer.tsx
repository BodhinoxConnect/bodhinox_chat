"use client";

/**
 * The AI helpers of the builder: a first draft of the whole shop, and one section (a new one, or new words for the open one). Everything
 * lands in the open draft as one undo step.
 *
 * "Write my shop": the owner describes the business, the AI store writer picks a theme and writes the texts, and they land in the open draft.
 */
import { AiSparkles } from '@/components/ui/ai-sparkles';
import { useEffect, useId, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { SECTION_IDEA_LIMITS } from "@/lib/ai/section-writer-limits";
import { STORE_IDEA_LIMITS, type StoreWriting } from "@/lib/ai/store-writer-limits";
import { authFetch } from "@/lib/auth/client";
import { MEMBER_LIMIT } from "@/lib/auth/errors";
import type { ShopSection } from "@/lib/commerce/shop-sections";
import type { ShopThemeT } from "@/lib/commerce/shop-theme-library";
import { applyWriting } from "@/lib/commerce/shop-writer-draft";
import { withChanges } from "./builder-blocks";
import { useBuilder } from "./builder-context";
import { newId } from "./builder-pages";

const KNOWN = ["ai_not_configured", "invalid"];
const problemKey = (code: string, status?: number) => `errors.${KNOWN.includes(code) ? code : status === 402 || status === 429 ? "limit" : "generic"}`;

/**
 * Asks for a new section, or for new words in `section`. Kept by the panel of the section, so the request goes on while one of its blocks is
 * open in the writer's place.
 */
export function useSectionWriter(section: ShopSection | null, onBuilt?: (section: ShopSection) => void) {
  const t = useTranslations("Commerce.storeEditor.writer");
  const { setSection, undo } = useBuilder();
  const id = useId();
  const back = useRef(undo);
  useEffect(() => { back.current = undo; }, [undo]);
  const [open, setOpen] = useState(false);
  const [idea, setIdea] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const title = t(section ? "sectionChange" : "sectionBuild");

  const write = async () => {
    setBusy(true);
    setProblem(null);
    const res = await authFetch("/api/commerce/store-site/section-writer", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idea, ...(section && { section }) }),
    }).catch(() => null);
    const data = (await res?.json().catch(() => ({}))) as { section?: ShopSection; code?: string; error?: string } | undefined;
    setBusy(false);
    if (!res?.ok || !data?.section) { 
      const key = problemKey(data?.code ?? "", res?.status);
      const message = data?.code === MEMBER_LIMIT && data.error ? data.error : t((key === "errors.invalid" ? "sectionInvalid" : key === "errors.generic" ? "sectionFailed" : key) as never);
      setProblem(message);
      if (!document.getElementById(id)) toast.error(message);
      return;
    }
    const built = data.section;
    // A change that was refused has said why; the idea stays, to be asked for again.
    if (section) { if (!setSection(section.id, (now) => withChanges(now, section, built))) return; }
    else onBuilt?.({ ...built, id: newId() });
    setIdea("");
    setOpen(false);
    toast.success(t("sectionDone"), { action: { label: t("undo"), onClick: () => back.current() } });
  };
  return { id, title, change: !!section, open, setOpen, idea, setIdea, busy, problem, write };
}

export function SectionWriter({ writer: { id, title, change, open, setOpen, idea, setIdea, busy, problem, write } }: { writer: ReturnType<typeof useSectionWriter> }) {
  const t = useTranslations("Commerce.storeEditor.writer");
  return (
    <div>
      {!open ? <Button type="button" variant="outline" data-ai="" className="w-full" onClick={() => setOpen(true)}><AiSparkles />{title}</Button> : (
        <div className="space-y-2">
          <Label htmlFor={id} className="text-[13px] font-medium">{title}</Label>
          <Textarea id={id} autoFocus rows={3} value={idea} maxLength={SECTION_IDEA_LIMITS.max} disabled={busy} placeholder={t(change ? "changePlaceholder" : "buildPlaceholder")} onChange={(e) => setIdea(e.target.value)} />
          <p className="text-xs text-muted-foreground">{t("sectionHint")}</p>
          {problem && <p role="alert" className="text-xs text-destructive">{problem}</p>}
          <div className="flex justify-end gap-2">
            <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setOpen(false)}>{t("cancel")}</Button>
            <Button type="button" size="sm" variant="outline" data-ai={busy ? 'busy' : ''} disabled={busy || idea.trim().length < SECTION_IDEA_LIMITS.min} onClick={() => void write()}>
              <AiSparkles />{busy ? t("writing") : t("sectionWrite")}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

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
    const data = (await res?.json().catch(() => ({}))) as { writing?: StoreWriting; code?: string; error?: string } | undefined;
    setBusy(false);
    if (!res?.ok || !data?.writing) {
      setProblem(data?.code === MEMBER_LIMIT && data.error ? data.error : t(problemKey(data?.code ?? "", res?.status) as never));
      return;
    }
    if (!update(applyWriting(doc, data.writing, themes))) return;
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
          <Button type="button" data-ai={busy ? 'busy' : ''} disabled={busy || idea.trim().length < STORE_IDEA_LIMITS.min} onClick={() => void write()}>
            <AiSparkles />{busy ? t("writing") : t("write")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
