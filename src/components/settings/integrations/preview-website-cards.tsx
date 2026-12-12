"use client";

// P4 UI preview (System B): Settings › Integrations, the website chat widget and the website lead
// forms and pop-ups. Nothing here is saved or live. System A must wire: a per-workspace widget and
// form config (colour, greeting, position, form fields, pop-up trigger) saved behind the settings
// role check, a public widget script on our own domain that opens a WhatsApp chat, a form-submit
// endpoint that creates a contact inside withTenant, and the real embed snippet with the workspace
// key. Until then the snippets below use a placeholder domain.

import { useState } from "react";
import { Copy, MessageCircle, PanelBottom } from "lucide-react";
import { toast } from "sonner";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { PillChoice, PreviewCard } from "@/components/preview/preview-kit";
import { cn } from "@/lib/utils";

/** A soft, rounded field (one focus ring from Input). */
export const PREVIEW_FIELD = "h-11 rounded-xl border-transparent bg-muted/60 sm:h-9";

/** Copy text to the clipboard with a toast (browser only, nothing is sent anywhere). */
export function useCopy() {
  const t = useTranslations("P4Preview.integrations");
  return (text: string) => {
    void navigator.clipboard?.writeText(text).then(
      () => toast.success(t("copied")),
      () => toast.error(t("copyFailed")),
    );
  };
}

/** A code block with a copy button; wraps nothing, scrolls sideways at 320px. */
export function CodeSnippet({ code, label }: { code: string; label: string }) {
  const t = useTranslations("P4Preview.integrations");
  const copy = useCopy();
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <p className="text-[13px] font-medium text-foreground">{label}</p>
        <Button type="button" size="sm" variant="outline" className="min-h-11 rounded-full sm:min-h-8" onClick={() => copy(code)}>
          <Copy className="size-3.5" aria-hidden />
          {t("copy")}
        </Button>
      </div>
      <pre className="max-w-full overflow-x-auto rounded-xl bg-muted/60 p-3 font-mono text-xs leading-relaxed text-foreground" tabIndex={0} aria-label={label}>
        {code}
      </pre>
    </div>
  );
}

// P4 UI preview: sample widget colours (WhatsApp green first).
const WIDGET_COLORS = [
  { id: "green", value: "#25D366" },
  { id: "teal", value: "#128C7E" },
  { id: "blue", value: "#2563EB" },
  { id: "black", value: "#111827" },
] as const;

type Side = "right" | "left";

export function ChatWidgetPreviewCard() {
  const t = useTranslations("P4Preview.integrations");
  const [color, setColor] = useState<string>(WIDGET_COLORS[0].value);
  const [greeting, setGreeting] = useState(() => t("widget.greetingDefault"));
  const [side, setSide] = useState<Side>("right");

  // P4 UI preview: placeholder script URL and key; System A swaps in the real ones.
  const snippet = `<script src="https://widget.example.com/chat.js"\n  data-key="wk_sample_7f3a9c" data-color="${color}"\n  data-position="${side}" async></script>`;

  return (
    <PreviewCard icon={MessageCircle} title={t("widget.title")} hint={t("widget.hint")}>
      <div className="grid gap-4 lg:grid-cols-2">
        <div className="space-y-4">
          <div className="space-y-2">
            <p className="text-[13px] font-medium text-foreground">{t("widget.color")}</p>
            <div role="radiogroup" aria-label={t("widget.color")} className="flex flex-wrap gap-2">
              {WIDGET_COLORS.map((c) => (
                <button key={c.id} type="button" role="radio" aria-checked={color === c.value} aria-label={t(`widget.colors.${c.id}`)}
                  onClick={() => setColor(c.value)}
                  className={cn("size-11 rounded-full outline-none transition-shadow focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-2 focus-visible:ring-offset-card sm:size-9",
                    color === c.value && "shadow-[0_0_0_2px_var(--card),0_0_0_4px_var(--foreground)]")}
                  style={{ background: c.value }} />
              ))}
            </div>
          </div>
          <div className="space-y-2">
            <label htmlFor="widget-greeting" className="text-[13px] font-medium text-foreground">{t("widget.greeting")}</label>
            <Input id="widget-greeting" value={greeting} maxLength={120} onChange={(e) => setGreeting(e.target.value)} className={PREVIEW_FIELD} />
          </div>
          <div className="space-y-2">
            <p className="text-[13px] font-medium text-foreground">{t("widget.position")}</p>
            <PillChoice<Side> label={t("widget.position")} value={side} onChange={setSide}
              options={[{ value: "right", label: t("widget.right") }, { value: "left", label: t("widget.left") }]} />
          </div>
        </div>

        {/* Live preview of a web page corner with the floating button. */}
        <div className="space-y-2">
          <p className="text-[13px] font-medium text-foreground">{t("widget.livePreview")}</p>
          <div className="relative h-52 overflow-hidden rounded-xl border bg-muted/40" aria-label={t("widget.livePreview")} role="img">
            <div className="space-y-2 p-4" aria-hidden>
              <div className="h-2.5 w-2/3 rounded-full bg-muted-foreground/15" />
              <div className="h-2.5 w-1/2 rounded-full bg-muted-foreground/15" />
              <div className="h-2.5 w-3/5 rounded-full bg-muted-foreground/15" />
            </div>
            <div className={cn("absolute bottom-4 flex max-w-[85%] flex-col gap-2", side === "right" ? "right-4 items-end" : "left-4 items-start")}>
              {greeting.trim() && (
                <div className="rounded-2xl bg-card px-3 py-2 text-[13px] text-foreground shadow-md">{greeting}</div>
              )}
              <span className="flex size-12 items-center justify-center rounded-full text-white shadow-lg" style={{ background: color }}>
                <MessageCircle className="size-6" aria-hidden />
              </span>
            </div>
          </div>
        </div>
      </div>
      <CodeSnippet code={snippet} label={t("widget.snippet")} />
    </PreviewCard>
  );
}

const FORM_FIELDS = ["name", "phone", "email", "city", "message"] as const;
type FormField = (typeof FORM_FIELDS)[number];
type Trigger = "load" | "delay" | "scroll" | "exit";

export function LeadFormsPreviewCard() {
  const t = useTranslations("P4Preview.integrations");
  // P4 UI preview: sample starting fields.
  const [fields, setFields] = useState<FormField[]>(["name", "phone"]);
  const [trigger, setTrigger] = useState<Trigger>("delay");
  const [seconds, setSeconds] = useState("8");

  const toggle = (f: FormField) => setFields((list) => (list.includes(f) ? list.filter((x) => x !== f) : [...list, f]));
  // Phone is always asked: the lead lands as a WhatsApp contact.
  const chosen = FORM_FIELDS.filter((f) => f === "phone" || fields.includes(f));
  const snippet = `<script src="https://widget.example.com/form.js"\n  data-form="lf_sample_2b81" data-show="${trigger}${trigger === "delay" ? `:${seconds || "0"}` : ""}" async></script>`;

  return (
    <PreviewCard icon={PanelBottom} title={t("forms.title")} hint={t("forms.hint")}>
      <div className="space-y-2">
        <p className="text-[13px] font-medium text-foreground">{t("forms.fields")}</p>
        <div className="flex flex-wrap gap-2">
          {FORM_FIELDS.map((f) => {
            const on = f === "phone" || fields.includes(f);
            return (
              <button key={f} type="button" aria-pressed={on} disabled={f === "phone"} onClick={() => toggle(f)}
                className={cn("min-h-11 rounded-full border px-3.5 text-[13px] font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/50 sm:min-h-8 disabled:cursor-default",
                  on ? "border-primary/40 bg-primary/10 text-[color-mix(in_srgb,var(--primary)_70%,black)] dark:text-primary" : "border-border bg-card text-muted-foreground hover:text-foreground")}>
                {t(`forms.field.${f}`)}
              </button>
            );
          })}
        </div>
        <p className="text-xs text-muted-foreground">{t("forms.phoneAlways")}</p>
      </div>
      <div className="space-y-2">
        <p className="text-[13px] font-medium text-foreground">{t("forms.when")}</p>
        <PillChoice<Trigger> label={t("forms.when")} value={trigger} onChange={setTrigger}
          options={(["load", "delay", "scroll", "exit"] as const).map((v) => ({ value: v, label: t(`forms.trigger.${v}`) }))} />
        {trigger === "delay" && (
          <div className="flex items-center gap-2">
            <Input aria-label={t("forms.seconds")} type="number" inputMode="numeric" min={0} max={120} value={seconds}
              onChange={(e) => setSeconds(e.target.value)} className={cn(PREVIEW_FIELD, "w-24")} />
            <span className="text-[13px] text-muted-foreground">{t("forms.seconds")}</span>
          </div>
        )}
      </div>
      {/* A tiny look at the pop-up with the chosen fields. */}
      <div className="rounded-xl border bg-muted/40 p-4">
        <div className="mx-auto max-w-xs space-y-2 rounded-xl bg-card p-4 shadow-sm">
          <p className="text-sm font-semibold text-foreground">{t("forms.popupTitle")}</p>
          {chosen.map((f) => (
            <div key={f} className="flex h-9 items-center rounded-lg bg-muted/60 px-3 text-[13px] text-muted-foreground">{t(`forms.field.${f}`)}</div>
          ))}
          <div className="flex h-9 items-center justify-center rounded-full bg-primary text-[13px] font-medium text-primary-foreground">{t("forms.popupSend")}</div>
        </div>
      </div>
      <CodeSnippet code={snippet} label={t("forms.snippet")} />
    </PreviewCard>
  );
}
