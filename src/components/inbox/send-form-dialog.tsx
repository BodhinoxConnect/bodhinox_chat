"use client";

/**
 * "Send form" from the inbox: pick a published WhatsApp form, write the
 * message and button text, send. The server refuses an unpublished form,
 * a blocked contact or a closed 24-hour window; its message is shown as is.
 */

import { useEffect, useState } from "react";
import { ClipboardList, Loader2, Send } from "lucide-react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { InlineError } from "@/components/ui/inline-error";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { authFetch } from "@/lib/auth/client";
import { useAuth } from "@/hooks/use-auth";
import { PhoneFrame } from "@/components/flows/phone-frame";
import { InteractivePreview } from "@/components/interactive/interactive-preview";
import { cn } from "@/lib/utils";

const CTA_MAX = 30;
const BODY_MAX = 1024;
const LINE_MAX = 60;

/**
 * Whether a failed send should get a new client_request_id before the next
 * try. A definite refusal (a 4xx, which the server answers before sending,
 * or 502, Meta's own rejection) sent nothing, so the next try is a new send;
 * reusing the id would hit the failed intent and look "uncertain". The
 * uncertain 409 (the only 409 without a refusal code), any other 5xx and a
 * network failure keep the id, so an unknown outcome is never re-sent.
 */
export function sendFormRejectedDefinitely(status: number, code: unknown): boolean {
  if (status === 502) return true;
  if (status < 400 || status >= 500) return false;
  return status !== 409 || typeof code === "string";
}

interface PublishedForm {
  id: string;
  name: string;
  status: string;
}

export function SendFormDialog({ open, onOpenChange, conversationId }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  conversationId: string;
}) {
  const t = useTranslations("Inbox.sendForm");
  const tI = useTranslations("Interactive");
  const { account } = useAuth();
  const [forms, setForms] = useState<PublishedForm[] | null>(null);
  const [formId, setFormId] = useState("");
  const [body, setBody] = useState("");
  const [cta, setCta] = useState("");
  const [header, setHeader] = useState("");
  const [footer, setFooter] = useState("");
  const [sending, setSending] = useState(false);
  // One id per send: a double click or a retry after an unknown outcome
  // never sends twice; a definite refusal gets a new one (see above).
  const [requestId, setRequestId] = useState("");
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!open) return;
    setRequestId(crypto.randomUUID());
    let cancelled = false;
    authFetch("/api/whatsapp/forms", { cache: "no-store" })
      .then(async (res) => (res.ok ? ((await res.json()) as { forms?: PublishedForm[] }).forms ?? [] : null))
      .catch(() => null)
      .then((list) => {
        if (cancelled) return;
        setFailed(!list);
        if (list) setForms(list.filter((f) => f.status === "published"));
      });
    return () => {
      cancelled = true;
    };
  }, [open, attempt]);

  const ready = Boolean(formId && body.trim() && cta.trim() && requestId) && !sending;

  const send = async () => {
    if (!ready) return;
    setSending(true);
    try {
      const res = await authFetch("/api/whatsapp/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          conversation_id: conversationId,
          message_type: "form",
          form_id: formId,
          content_text: body,
          form_cta: cta,
          form_header: header || undefined,
          form_footer: footer || undefined,
          client_request_id: requestId,
        }),
      });
      const json = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
      if (!res.ok) {
        if (sendFormRejectedDefinitely(res.status, json.code)) setRequestId(crypto.randomUUID());
        toast.error(json.error || t("failed"));
        return;
      }
      toast.success(t("sent"));
      setBody("");
      setCta("");
      setHeader("");
      setFooter("");
      onOpenChange(false);
    } catch {
      toast.error(t("failed"));
    } finally {
      setSending(false);
    }
  };

  // Left: the form and the message as grouped rows (header, message, footer, button).
  // Right: a phone showing the message as the customer will see it, with the button
  // that opens the form under it. Each field keeps its full label (with its limit) for
  // screen readers; the message shows how many characters are left.
  const row = "flex min-h-10 items-center gap-2.5 px-3 transition-colors focus-within:bg-black/[0.03] dark:focus-within:bg-white/[0.04]";
  const rowLabel = "text-muted-foreground w-20 shrink-0 text-[13px]";
  const bare = "h-10 min-w-0 flex-1 bg-transparent text-[13px] outline-none placeholder:text-muted-foreground";
  const count = "text-muted-foreground/70 shrink-0 text-[11px] tabular-nums";
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="gap-3 sm:max-w-3xl">
        <DialogHeader className="flex-row items-center gap-3 pe-8">
          <span className="bg-primary/12 text-primary grid size-9 shrink-0 place-items-center rounded-xl" aria-hidden>
            <ClipboardList className="size-[18px]" />
          </span>
          <div className="min-w-0 space-y-0.5">
            <DialogTitle className="text-[15px] font-semibold">{t("title")}</DialogTitle>
            <DialogDescription className="text-[12px] leading-4">{t("windowHelp")}</DialogDescription>
          </div>
        </DialogHeader>

        {/* Beside the form the window grows until the whole phone shows. */}
        <div className="@container -mx-1 max-h-[64vh] sm:max-h-[calc(100dvh-190px)] overflow-y-auto overscroll-contain px-1 slim-scroll">
          <div className="flex flex-col gap-4 @2xl:flex-row">
            <div className="flex min-w-0 flex-1 flex-col gap-3">
              <div className="space-y-1">
                <label htmlFor="send-form-form" className="text-muted-foreground px-1 text-[11px] font-semibold tracking-wide uppercase">{t("form")}</label>
                <Select value={formId} items={(forms ?? []).map((f) => ({ value: f.id, label: f.name }))} onValueChange={(v) => setFormId(v ?? "")}>
                  <SelectTrigger id="send-form-form" className="!bg-muted ring-1 ring-black/[0.05] !shadow-none dark:!bg-muted/60 dark:ring-white/[0.06] h-10 w-full rounded-2xl border-transparent px-3 text-[13px]">
                    <SelectValue placeholder={t("pickForm")} />
                  </SelectTrigger>
                  <SelectContent>
                    {(forms ?? []).map((f) => <SelectItem key={f.id} value={f.id}>{f.name}</SelectItem>)}
                  </SelectContent>
                </Select>
                {failed && <InlineError className="py-3" onRetry={() => setAttempt((n) => n + 1)} />}
                {!failed && forms !== null && forms.length === 0 && <p className="text-muted-foreground px-1 text-[12px]">{t("noForms")}</p>}
              </div>

              <div className="space-y-1">
                <p className="text-muted-foreground px-1 text-[11px] font-semibold tracking-wide uppercase">{t("preview")}</p>
                <div data-send-form-fields className="bg-muted ring-1 ring-black/[0.05] dark:bg-muted/60 dark:ring-white/[0.06] divide-border/70 divide-y overflow-hidden rounded-2xl">
                  <label className={row}>
                    <span className={rowLabel}>{tI("headerShort")}</span>
                    <input id="send-form-header" aria-label={t("header", { max: LINE_MAX })} value={header} maxLength={LINE_MAX}
                      onChange={(e) => setHeader(e.target.value)} placeholder={tI("optional")} className={cn(bare, "font-semibold")} />
                    <span className={count}>{header.length}/{LINE_MAX}</span>
                  </label>
                  <div className="px-3 pt-2.5 pb-2 transition-colors focus-within:bg-black/[0.03] dark:focus-within:bg-white/[0.04]">
                    <textarea id="send-form-body" aria-label={t("body", { max: BODY_MAX })} value={body} maxLength={BODY_MAX} rows={3}
                      onChange={(e) => setBody(e.target.value)} placeholder={t("bodyShort")}
                      className="placeholder:text-muted-foreground field-sizing-content max-h-40 min-h-16 w-full resize-none bg-transparent text-[13px] leading-5 outline-none" />
                    <p className={cn("text-end text-[11px] tabular-nums", body.length > BODY_MAX - 50 ? "text-amber-600" : "text-muted-foreground/70")}>
                      {BODY_MAX - body.length}
                    </p>
                  </div>
                  <label className={row}>
                    <span className={rowLabel}>{tI("footerShort")}</span>
                    <input id="send-form-footer" aria-label={t("footer", { max: LINE_MAX })} value={footer} maxLength={LINE_MAX}
                      onChange={(e) => setFooter(e.target.value)} placeholder={tI("optional")} className={bare} />
                    <span className={count}>{footer.length}/{LINE_MAX}</span>
                  </label>
                  <label className={row}>
                    <span className={rowLabel}>{t("buttonShort")}</span>
                    <input id="send-form-cta" aria-label={t("cta", { max: CTA_MAX })} value={cta} maxLength={CTA_MAX}
                      onChange={(e) => setCta(e.target.value)} placeholder={t("ctaPlaceholder")} className={cn(bare, "text-primary font-medium")} />
                    <span className={count}>{cta.length}/{CTA_MAX}</span>
                  </label>
                </div>
              </div>
            </div>

            {/* The phone, as in the Interactive message: what the customer will see. */}
            <div className="flex shrink-0 justify-center @2xl:sticky @2xl:top-0 @2xl:w-[264px] @2xl:self-start">
              <PhoneFrame channel="whatsapp" title={account?.name || tI("phoneBusiness")} subtitle={tI("phoneSubtitle")}
                compact>
                <InteractivePreview
                  payload={{
                    kind: "buttons",
                    body,
                    header: header || undefined,
                    footer: footer || undefined,
                    buttons: [{ id: "form", title: cta, action: { type: "url", url: "" } }],
                  }}
                  labels={{ body: t("bodyShort"), button: t("ctaPlaceholder"), link: "" }}
                />
              </PhoneFrame>
            </div>
          </div>
        </div>

        <DialogFooter className="gap-2">
          <Button variant="outline" className="rounded-full" onClick={() => onOpenChange(false)}>{t("cancel")}</Button>
          <Button className="rounded-full" onClick={() => void send()} disabled={!ready}>
            {sending ? <Loader2 className="size-4 animate-spin" /> : <Send className="size-4 rtl:-scale-x-100" />}
            {t("send")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
