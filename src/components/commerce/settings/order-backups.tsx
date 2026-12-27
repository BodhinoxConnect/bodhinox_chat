"use client";

/**
 * Commerce -> Store settings -> Notifications: the backup SMS of each built-in order message (v2.3-d), one rule per kind. A row opens a sheet with the
 * shared form. Admins edit, agents read (the API and RLS enforce the same). Nothing shows while the switch is off.
 */
import { useCallback, useState } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { Loader2 } from "lucide-react";
import { SettingsSheetFooter } from "@/components/settings/settings-row";
import { fallbackBody, fallbackProblem, fallbackRefusalOf, FallbackRuleForm, type FallbackRefusal } from "@/components/sms/fallback-rule";
import { PARENT_KINDS, shownFallback, type EditedFallback } from "@/components/sms/parent-backup";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { GroupedListRow } from "@/components/ui/grouped-list";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { authFetch } from "@/lib/auth/client";
import type { OrderFallbackView } from "@/lib/commerce/order-fallbacks";
import { sendFallbackEmailUiEnabled, sendFallbackUiEnabled } from "@/lib/fallback/flag";
import { LoadFailedCard, useCardLoad } from "./card-load";

const URL = "/api/commerce/order-fallbacks";
type Message = OrderFallbackView["messages"][number];

export function OrderBackups({ canEdit }: { canEdit: boolean }) {
  return sendFallbackUiEnabled() ? <OrderBackupsCard canEdit={canEdit} /> : null;
}

export function OrderBackupsCard({ canEdit }: { canEdit: boolean }) {
  const t = useTranslations("Commerce.orderBackup");
  const tk = useTranslations("Commerce.orders.timeline.messageKinds");
  const tr = useTranslations("Integrations.commerceRules");
  const ts = useTranslations("Settings.shopify.fields");
  const [title, help] = sendFallbackEmailUiEnabled() ? [t("titleAny"), t("helpAny")] : [t("title"), t("help")];
  const [view, setView] = useState<OrderFallbackView | null>(null);
  const [open, setOpen] = useState<Message["kind"] | null>(null);
  const [edited, setEdited] = useState<EditedFallback>(undefined);
  const [refusal, setRefusal] = useState<FallbackRefusal | null>(null);
  const [busy, setBusy] = useState(false);

  const { failed, load } = useCardLoad(useCallback(async () => {
    const res = await authFetch(URL, { cache: "no-store" });
    if (res.ok) setView(((await res.json()) as { fallbacks: OrderFallbackView }).fallbacks);
    return res;
  }, []));

  const show = (kind: Message["kind"] | null) => { setOpen(kind); setEdited(undefined); setRefusal(null); };

  async function save(kind: Message["kind"]) {
    const problem = fallbackProblem(edited ?? null);
    if (problem) return setRefusal(problem);
    setBusy(true);
    try {
      const res = await authFetch(URL, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ kind, fallback: fallbackBody(edited ?? null) ?? null }) });
      const json = (await res.json().catch(() => ({}))) as { fallbacks?: OrderFallbackView };
      if (res.ok && json.fallbacks) {
        setView(json.fallbacks);
        show(null);
        toast.success(tr("saved"));
        return;
      }
      const refused = fallbackRefusalOf(json);
      if (refused) setRefusal(refused); else toast.error(tr("saveFailed"));
    } catch {
      toast.error(tr("saveFailed"));
    } finally {
      setBusy(false);
    }
  }

  if (failed) return <LoadFailedCard title={title} onRetry={() => void load()} />;
  if (!view?.enabled) return null;
  const message = view.messages.find((m) => m.kind === open);
  const fieldLabel = (kind: Message["kind"], field: string) => (field === "product_name" ? t("productName")
    : field === "link" ? (kind === "digital_delivery" ? tk(kind) : ts("tracking_url")) : tr(`fields.${field}`));

  return (
    <Card>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
        <CardDescription>{help}</CardDescription>
      </CardHeader>
      <CardContent className="px-0">
        {view.messages.map((m) => (
          <GroupedListRow key={m.kind} title={tk(m.kind)} trailing={tr(m.fallback ? "on" : "off")} chevron onClick={() => show(m.kind)} />
        ))}
      </CardContent>
      <Sheet open={!!message} onOpenChange={(next) => { if (!next && !busy) show(null); }}>
        <SheetContent size="md" className="overflow-y-auto">
          {message && (
            <>
              <SheetHeader>
                <SheetTitle>{tk(message.kind)}</SheetTitle>
                <SheetDescription>{help}</SheetDescription>
              </SheetHeader>
              <div className="px-4 pb-4">
                <FallbackRuleForm value={shownFallback(edited, message.fallback)} onChange={(next) => { setEdited(next); setRefusal(null); }}
                  marketing={message.marketing} kinds={PARENT_KINDS} fields={message.fields.map((f) => ({ value: f, label: fieldLabel(message.kind, f) }))}
                  refusal={refusal} disabled={!canEdit || busy} />
              </div>
              {canEdit && (
                <SettingsSheetFooter flush cancel>
                  <Button type="button" className="min-h-11 sm:min-h-9" disabled={busy || edited === undefined} onClick={() => void save(message.kind)}>
                    {busy && <Loader2 className="size-4 animate-spin" aria-hidden />}
                    {tr("save")}
                  </Button>
                </SettingsSheetFooter>
              )}
            </>
          )}
        </SheetContent>
      </Sheet>
    </Card>
  );
}
