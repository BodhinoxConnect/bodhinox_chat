"use client";

/**
 * "Change with AI": the owner says in plain words what should be different on the open page. The answer (shop-changer.ts) goes into the draft as one
 * undo step, listed in plain words over the sections, to keep or undo; until then the draft is not saved by itself.
 */
import { useEffect, useId, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { AiSparkles } from "@/components/ui/ai-sparkles";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { SECTION_IDEA_LIMITS } from "@/lib/ai/section-writer-limits";
import type { ShopChange, ShopProposal } from "@/lib/ai/shop-changer-limits";
import { authFetch } from "@/lib/auth/client";
import { MEMBER_LIMIT } from "@/lib/auth/errors";
import { parseSection } from "@/lib/commerce/shop-sections";
import { useBuilder } from "./builder-context";
import { mainPageOf, newId, withSections } from "./builder-pages";

export function AiChangeDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const t = useTranslations("Commerce.storeEditor");
  const { doc, sections, sectionPage, setPage, select, propose, aiIdea, setAiIdea } = useBuilder();
  const id = useId();
  // The draft as it is when the answer comes: one changed meanwhile is not what was asked about.
  const now = useRef(doc);
  useEffect(() => { now.current = doc; }, [doc]);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const write = async () => {
    setProblem(null);
    // A value that is still being typed would be refused with the whole page.
    try { sections.forEach((section) => parseSection(section, "section")); } catch { setProblem(t("aiChange.unfinished")); return; }
    setBusy(true);
    const { colors, layout, style } = doc.theme;
    const res = await authFetch("/api/commerce/store-site/ai-change", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ idea: aiIdea, template: doc.template, theme: { colors, layout, style }, sections, hasMain: !!mainPageOf(doc, sectionPage) }),
    }).catch(() => null);
    const data = (await res?.json().catch(() => ({}))) as { proposal?: ShopProposal; code?: string; error?: string } | undefined;
    setBusy(false);
    const proposal = data?.proposal;
    if (!res?.ok || !proposal || now.current !== doc) {
      setProblem(data?.code === MEMBER_LIMIT && data.error ? data.error : t(data?.code === "ai_not_configured" ? "writer.errors.ai_not_configured" : data?.code === "invalid" ? "writer.sectionInvalid"
        : res?.status === 402 || res?.status === 429 ? "writer.errors.limit" : "aiChange.failed"));
      return;
    }
    // Added sections come with a placeholder for an id.
    const known = new Set(sections.map((section) => section.id));
    const next = proposal.sections.map((section) => (known.has(section.id) ? section : { ...section, id: newId() }));
    if (!propose({ ...withSections(doc, sectionPage, next), theme: { ...doc.theme, ...proposal.theme } }, proposal.changes)) return;
    select(null);
    setPage(sectionPage);
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!busy) onOpenChange(next); }}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t("aiChange.title")}</DialogTitle>
          <DialogDescription>{t("aiChange.description")}</DialogDescription>
        </DialogHeader>
        <div className="space-y-2">
          <Label htmlFor={id}>{t("aiChange.idea")}</Label>
          <Textarea id={id} rows={4} value={aiIdea} maxLength={SECTION_IDEA_LIMITS.max} disabled={busy} placeholder={t("aiChange.placeholder")} onChange={(e) => setAiIdea(e.target.value)} />
          <p className="text-xs text-muted-foreground">{t("aiChange.hint")}</p>
          {problem && <p role="alert" className="text-sm text-destructive">{problem}</p>}
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={busy} onClick={() => onOpenChange(false)}>{t("writer.cancel")}</Button>
          <Button type="button" data-ai={busy ? "busy" : ""} disabled={busy || aiIdea.trim().length < SECTION_IDEA_LIMITS.min} onClick={() => void write()}>
            <AiSparkles />{busy ? t("aiChange.writing") : t("aiChange.write")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** What the proposal on the page changes, with Keep and Undo. Nothing while there is none. */
export function AiProposal() {
  const t = useTranslations("Commerce.storeEditor");
  const colors = useTranslations("Commerce.storeSite.colors");
  const { proposal, keepProposal, dropProposal } = useBuilder();
  if (!proposal) return null;
  const said = (change: ShopChange): string => {
    if (change.op === "color") return t("aiChange.did.change", { name: colors(change.name) });
    if (change.op === "look") return t("aiChange.did.change", { name: t(`look.${change.name}.label` as never) });
    const name = change.name ?? t(`sections.${change.type}`);
    const fields = change.fields?.filter((key) => t.has(`fields.${key}` as never)).map((key) => t(`fields.${key}` as never)).join(", ");
    if (change.op !== "edit") return t(`aiChange.did.${change.op}`, { name });
    return fields ? t("aiChange.did.edit", { name, fields }) : t("aiChange.did.change", { name });
  };
  return (
    <div role="status" className="flex shrink-0 flex-wrap items-center gap-x-6 gap-y-2 border-b border-border bg-muted/50 px-4 py-2.5">
      <div className="min-w-0 flex-1 basis-60 space-y-1">
        <h3 className="text-[13px] font-medium">{t("aiChange.proposed")}</h3>
        <ul className="flex max-h-24 list-disc flex-wrap gap-x-8 gap-y-0.5 overflow-y-auto ps-4 text-[13px] break-words">{proposal.map((change, i) => <li key={i}>{said(change)}</li>)}</ul>
        <p className="text-xs text-muted-foreground">{t("aiChange.notSaved")}</p>
      </div>
      <div className="ms-auto flex flex-wrap justify-end gap-2">
        <Button type="button" size="sm" variant="ghost" onClick={dropProposal}>{t("writer.undo")}</Button>
        <Button type="button" size="sm" onClick={keepProposal}>{t("aiChange.keep")}</Button>
      </div>
    </div>
  );
}
