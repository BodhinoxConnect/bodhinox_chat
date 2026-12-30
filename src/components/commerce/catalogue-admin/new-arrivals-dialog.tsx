"use client";

/**
 * "Send as new arrivals": pick an approved carousel template whose card count
 * matches the chosen products, an audience, and start the campaign. The server
 * (POST /api/commerce/new-arrivals) fills the cards and creates the campaign
 * through the same path as the broadcast wizard; this dialog only collects the
 * choices.
 */
import { useEffect, useMemo, useState } from "react";
import { useTranslations } from "next-intl";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Input } from "@/components/ui/input";
import { FormRow, FormRows } from "@/components/ui/form-rows";
import { fetchLists, fetchSegments, pickableLists, type ListSummary, type SegmentSummary } from "@/lib/audience/client";
import { NUMBER_NOT_ALLOWED } from "@/lib/auth/errors";
import { createClient } from "@/lib/data/client";
import { templateOnNumber } from "@/components/templates/template-manager-helpers";
import { templateSendNeeds } from "@/lib/whatsapp/template-send-params";
import { templateKindOf } from "@/lib/whatsapp/template-validators";
import type { MessageTemplate } from "@/types";
import { sendNewArrivals } from "./catalogue-api";
import { campaignSendFrom, NumberSelect } from "@/components/settings/numbers/number-select";
import { numberLabel, useWhatsAppNumbers } from "@/components/settings/numbers/use-whatsapp-numbers";
import { OptionSelect } from "@/components/ui/option-select";

type AudienceKind = "all" | "segment" | "list";

export function NewArrivalsDialog({ open, onOpenChange, productIds, onDone }: {
  open: boolean; onOpenChange: (open: boolean) => void; productIds: string[]; onDone: () => void;
}) {
  const t = useTranslations("Commerce.catalogue.newArrivals");
  const tn = useTranslations("whatsappNumbers");
  const te = useTranslations("Campaigns.actions.errors");
  const { numbers: allNumbers, loading: loadingNumbers } = useWhatsAppNumbers();
  const [chosenNumberId, setChosenNumberId] = useState<string | null>(null);
  const [templates, setTemplates] = useState<MessageTemplate[] | null>(null);
  const [segments, setSegments] = useState<SegmentSummary[]>([]);
  const [lists, setLists] = useState<ListSummary[]>([]);
  const [templateId, setTemplateId] = useState("");
  const [kind, setKind] = useState<AudienceKind>("all");
  const [targetId, setTargetId] = useState("");
  const [name, setName] = useState(() => t("defaultName"));
  const [values, setValues] = useState<Record<number, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    createClient().from("message_templates").select("*").eq("status", "APPROVED").order("created_at", { ascending: false })
      .then(({ data }: { data: MessageTemplate[] | null }) => setTemplates((data ?? []).filter((x) => templateKindOf(x) === "carousel")), () => setTemplates([]));
    fetchSegments().then(setSegments).catch(() => setSegments([]));
    fetchLists().then((all) => setLists(pickableLists(all))).catch(() => setLists([]));
  }, [open]);

  const usable = useMemo(() => (templates ?? []).filter((x) => (x.cards?.length ?? 0) === productIds.length), [templates, productIds.length]);
  const template = usable.find((x) => x.id === templateId) ?? null;
  const templateWaba = (template as { waba_id?: string | null } | null)?.waba_id ?? null;
  const defaultNumber = allNumbers.find((n) => n.is_default);
  const { numbers, from: fromNumberId, noDefault } = campaignSendFrom(allNumbers, allNumbers.filter((n) => templateOnNumber({ waba_id: templateWaba }, n.waba_id)), chosenNumberId);
  const topVars = template ? templateSendNeeds(template).bodyVars : [];
  const bodyValues = topVars.map((n) => values[n] ?? "");

  const audienceReady = kind === "all" || !!targetId;
  const ready = !loadingNumbers && !!template && !!name.trim() && audienceReady && bodyValues.every((v) => v.trim());

  async function submit() {
    if (!template) return;
    setBusy(true); setError(null);
    const audience = kind === "all" ? { type: "all" } : kind === "segment" ? { type: "segment", segmentId: targetId } : { type: "list", listId: targetId };
    const r = await sendNewArrivals({ name: name.trim(), templateId: template.id, productIds, audience, bodyValues: topVars.length ? bodyValues.map((v) => v.trim()) : undefined,
      ...(fromNumberId ? { whatsappConfigId: fromNumberId } : {}) });
    setBusy(false);
    if (!r.ok) { setError(r.code === NUMBER_NOT_ALLOWED ? te(NUMBER_NOT_ALLOWED) : r.error || t("failed")); return; }
    toast.success(t("started"));
    onOpenChange(false);
    onDone();
  }

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent size="md" className="w-full gap-0">
        <SheetHeader>
          <SheetTitle>{t("title")}</SheetTitle>
          <SheetDescription>{t("description", { count: productIds.length })}</SheetDescription>
        </SheetHeader>
        <div className="flex-1 space-y-4 overflow-y-auto px-4 pb-4">
        {templates === null ? (
          <div className="flex justify-center p-4"><Loader2 className="h-5 w-5 animate-spin text-muted-foreground" aria-label={t("loading")} /></div>
        ) : (
          <div className="space-y-3">
            <FormRows>
              <FormRow label={t("template")} help={usable.length === 0 ? t("noTemplates", { count: productIds.length }) : undefined}>
                <OptionSelect fit aria-label={t("template")} value={templateId} onValueChange={(v) => { setTemplateId(v); setChosenNumberId(null); }}
                  options={[{ value: "", label: t("choose") }, ...usable.map((x) => ({ value: x.id, label: x.name }))]} />
              </FormRow>
              {allNumbers.length > 1 && (
                <FormRow label={tn("picker.sendFrom")} htmlFor="na-send-from">
                  <NumberSelect id="na-send-from" numbers={numbers} value={fromNumberId} onChange={setChosenNumberId}
                    emptyLabel={noDefault ? null : defaultNumber ? tn("picker.defaultNumber", { name: numberLabel(defaultNumber, tn) }) : tn("picker.defaultNumberUnset")}
                    className="w-52 max-w-full border-transparent" />
                </FormRow>
              )}
              {topVars.map((n) => (
                <FormRow key={n} label={t("messageValue", { n })} htmlFor={`na-var-${n}`}>
                  <Input id={`na-var-${n}`} value={values[n] ?? ""} maxLength={1024} className="w-52 max-w-full border-transparent bg-card"
                    onChange={(e) => setValues((v) => ({ ...v, [n]: e.target.value }))} />
                </FormRow>
              ))}
              <FormRow label={t("audience")}>
                <OptionSelect fit aria-label={t("audience")} value={kind} onValueChange={(v) => { setKind(v as AudienceKind); setTargetId(""); }}
                  options={[{ value: "all", label: t("audAll") }, { value: "segment", label: t("audSegment") }, { value: "list", label: t("audList") }]} />
              </FormRow>
              {kind !== "all" && (
                <FormRow label={t(kind === "segment" ? "audSegment" : "audList")}>
                  <OptionSelect fit aria-label={t(kind === "segment" ? "audSegment" : "audList")} value={targetId} onValueChange={(v) => setTargetId(v)}
                    options={[{ value: "", label: t("choose") }, ...(kind === "segment" ? segments : lists).map((x) => ({ value: x.id, label: x.name }))]} />
                </FormRow>
              )}
              <FormRow label={t("campaignName")} htmlFor="na-name">
                <Input id="na-name" value={name} maxLength={200} className="w-52 max-w-full border-transparent bg-card" onChange={(e) => setName(e.target.value)} />
              </FormRow>
            </FormRows>
            <p className="text-xs text-muted-foreground">{t("consentNote")}</p>
            <p className="text-xs text-muted-foreground">{t("orderNote")}</p>
            {error && <p role="alert" className="rounded-lg bg-destructive/10 p-2 text-sm text-destructive">{error}</p>}
          </div>
        )}
        </div>
        <SheetFooter className="border-t border-border sm:flex-row sm:justify-end">
          <Button variant="outline" onClick={() => onOpenChange(false)}>{t("cancel")}</Button>
          <Button disabled={!ready || busy} onClick={() => void submit()}>
            {busy && <Loader2 className="h-4 w-4 animate-spin" />} {t("send")}
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
