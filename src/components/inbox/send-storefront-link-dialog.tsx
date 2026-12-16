"use client";

/**
 * "Send storefront link" from the inbox (design E12): issues a secure link
 * bound to this conversation's contact (the store, or the status of their
 * latest order) and sends it from the conversation's number. Permission
 * commerce.checkout. The link itself never reaches this browser: only the
 * customer receives it. One client request id per open dialog, so a double
 * click or a retry never sends twice.
 */
import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { Link2, Loader2, Package, Send, Store } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { storeApi } from "@/components/commerce/settings/settings-api";

export interface SendStorefrontLinkDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  conversationId: string;
}

const MESSAGE_MAX = 900;

export function SendStorefrontLinkDialog({ open, onOpenChange, conversationId }: SendStorefrontLinkDialogProps) {
  const t = useTranslations("Commerce.storefrontLink");
  const te = useTranslations("Commerce.settings.errors");
  const [purpose, setPurpose] = useState<"shop" | "status">("shop");
  const [ttl, setTtl] = useState("24");
  const [message, setMessage] = useState("");
  const [requestId, setRequestId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setRequestId(crypto.randomUUID());
    setError(null);
    setMessage((m) => m || t("defaultMessage"));
  }, [open, t]);

  const hours = Number(ttl);
  const ttlValid = Number.isInteger(hours) && hours >= 1 && hours <= 168;

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      const r = await storeApi.sendLink({
        conversation_id: conversationId, purpose, ttl_hours: hours, message: message.trim() || null, client_request_id: requestId,
      });
      if (r.ok) {
        toast.success(t("sent"));
        onOpenChange(false);
        return;
      }
      setError(r.code ? te(r.code as never) : r.error ?? t("failed"));
      // An unknown outcome may have reached the customer: never offer a second send of the same request.
      if (r.code !== "send_uncertain") setRequestId(crypto.randomUUID());
    } catch {
      setError(t("failed"));
    } finally {
      setBusy(false);
    }
  }

  const label = "text-muted-foreground block px-1 pb-1 text-[11px] font-semibold tracking-wide uppercase";
  const purposes = [
    { value: "shop" as const, icon: Store, text: t("purposeShop") },
    { value: "status" as const, icon: Package, text: t("purposeStatus") },
  ];

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="gap-3 sm:max-w-md">
        <DialogHeader className="flex-row items-center gap-3 pe-8">
          <span className="bg-primary/12 text-primary grid size-9 shrink-0 place-items-center rounded-xl" aria-hidden>
            <Store className="size-[18px]" />
          </span>
          <div className="min-w-0 space-y-0.5">
            <DialogTitle className="text-[15px] font-semibold">{t("title")}</DialogTitle>
            <DialogDescription className="text-[12px] leading-4">{t("description")}</DialogDescription>
          </div>
        </DialogHeader>
        <div className="space-y-3">
          {/* What the link opens: two tiles, the chosen one in the accent colour. */}
          <div role="radiogroup" aria-label={t("purpose")} className="grid grid-cols-2 gap-2">
            {purposes.map(({ value, icon: Icon, text }) => (
              <button key={value} type="button" role="radio" aria-checked={purpose === value} onClick={() => setPurpose(value)}
                className={cn(
                  "flex min-w-0 items-center gap-2.5 rounded-xl px-3 py-2.5 text-start text-[13px] font-medium ring-1 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
                  purpose === value ? "bg-primary/10 text-primary ring-primary/40" : "bg-muted/60 hover:bg-muted ring-transparent"
                )}>
                <span className={cn("grid size-7 shrink-0 place-items-center rounded-lg", purpose === value ? "bg-primary text-primary-foreground" : "bg-card text-muted-foreground")}>
                  <Icon className="size-3.5" aria-hidden />
                </span>
                <span className="min-w-0 leading-4">{text}</span>
              </button>
            ))}
          </div>

          <div>
            <label htmlFor="sfl-ttl" className={label}>{t("ttl")}</label>
            <div className="flex flex-wrap items-center gap-1.5">
              {[1, 24, 72, 168].map((h) => (
                <button key={h} type="button" aria-pressed={hours === h} onClick={() => setTtl(String(h))}
                  className={cn("h-8 rounded-full px-3 text-[12px] font-semibold tabular-nums transition-colors",
                    hours === h ? "bg-primary text-primary-foreground" : "bg-muted/60 hover:bg-muted text-foreground")}>
                  {h}h
                </button>
              ))}
              <div className={cn("bg-muted/60 flex h-8 items-center rounded-full pe-3 ps-1 ring-1", ttlValid ? "ring-transparent" : "ring-destructive/60")}>
                <input id="sfl-ttl" type="number" min={1} max={168} value={ttl} onChange={(e) => setTtl(e.target.value)} aria-invalid={!ttlValid}
                  className="w-12 bg-transparent text-center text-[12px] font-semibold tabular-nums outline-none [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none" />
                <span className="text-muted-foreground text-[12px]">h</span>
              </div>
            </div>
            <p className="text-muted-foreground px-1 pt-1 text-[11px] leading-4">{t("ttlHelp")}</p>
          </div>

          {/* The message as the customer sees it: the text, then the link under it. */}
          <div>
            <label htmlFor="sfl-message" className={label}>{t("message")}</label>
            <div className="bg-muted/60 rounded-2xl p-2">
              <div className="bg-card ring-border/60 focus-within:ring-primary/35 rounded-xl px-3 pt-2 pb-2.5 ring-1 transition-shadow">
                <textarea id="sfl-message" value={message} maxLength={MESSAGE_MAX} rows={2} onChange={(e) => setMessage(e.target.value)}
                  className="field-sizing-content placeholder:text-muted-foreground/70 max-h-32 min-h-10 w-full resize-none bg-transparent text-[13px] leading-5 outline-none" />
                <p className="text-primary flex items-center gap-1.5 text-[12px] font-medium" aria-hidden>
                  <Link2 className="size-3.5" />
                  {purpose === "shop" ? t("purposeShop") : t("purposeStatus")}
                </p>
              </div>
            </div>
            <p className="text-muted-foreground px-1 pt-1 text-[11px] leading-4">{t("messageHelp")}</p>
          </div>
          {error && <p className="text-destructive bg-destructive/10 rounded-xl px-3 py-2 text-[12px]" role="alert">{error}</p>}
        </div>
        <DialogFooter className="gap-2">
          <Button variant="outline" className="rounded-full" onClick={() => onOpenChange(false)} disabled={busy}>{t("cancel")}</Button>
          <Button className="rounded-full" onClick={submit} disabled={busy || !ttlValid || !requestId}>
            {busy ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <Send className="size-4 rtl:-scale-x-100" aria-hidden />} {t("send")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
