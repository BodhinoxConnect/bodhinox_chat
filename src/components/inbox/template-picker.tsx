"use client";

import { useEffect, useMemo, useState } from "react";
import { createClient } from "@/lib/data/client";
import type { MessageTemplate } from "@/types";
import { templateOnNumber } from "@/components/templates/template-manager-helpers";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  ArrowLeft,
  Copy,
  ExternalLink,
  FileText,
  Image as ImageIcon,
  LayoutTemplate,
  ListChecks,
  Loader2,
  MapPin,
  Phone,
  PhoneCall,
  Reply,
  Search,
  Video,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { useAuth } from "@/hooks/use-auth";
import { PhoneFrame } from "@/components/flows/phone-frame";

/** A template category's pill colour (Marketing, Utility, Authentication). */
const CATEGORY_TONE: Record<string, string> = {
  MARKETING: "bg-violet-500/12 text-violet-700 dark:text-violet-300",
  UTILITY: "bg-sky-500/12 text-sky-700 dark:text-sky-300",
  AUTHENTICATION: "bg-amber-500/12 text-amber-700 dark:text-amber-300",
};
import {
  COUPON_CODE_MAX_LENGTH,
  templateSendNeeds,
  type TemplateSendNeeds,
} from "@/lib/whatsapp/template-send-params";
import {
  AUTH_CODE_MAX_LENGTH,
  type SendTimeParams,
} from "@/lib/whatsapp/template-send-builder";
import { useTranslations } from "next-intl";

/** Everything the picker collected; sent as `template_message_params`. */
export type TemplateSendValues = SendTimeParams & { body: string[] };

interface TemplatePickerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSelect: (template: MessageTemplate, values: TemplateSendValues) => void;
  /** The sending number's WABA: only its templates are listed (templateOnNumber). Absent lists every approved template. */
  numberWabaId?: string | null;
}

function renderBodyPreview(body: string, params: string[]): string {
  return body.replace(/\{\{(\d+)\}\}/g, (_, raw) => {
    const idx = Number(raw) - 1;
    const value = params[idx];
    return value && value.trim().length > 0 ? value : `{{${raw}}}`;
  });
}

const BUTTON_ICON = { QUICK_REPLY: Reply, URL: ExternalLink, PHONE_NUMBER: Phone, COPY_CODE: Copy, FLOW: ListChecks, VOICE_CALL: PhoneCall } as const;
const MEDIA_ICON = { image: ImageIcon, video: Video, document: FileText, location: MapPin } as const;

/**
 * The template as WhatsApp draws it on the customer's phone: the header (text,
 * or a tile for media), the body with the values typed so far, the footer and
 * the buttons as full-width rows. Shown in the phone beside the list.
 */
function TemplateBubble({ template, body, header }: { template: MessageTemplate; body: string; header?: string }) {
  const media = template.header_type && template.header_type !== "text" ? template.header_type : null;
  const MediaIcon = media ? MEDIA_ICON[media] : null;
  return (
    <div data-template-bubble className="bg-card text-foreground w-full max-w-[220px] overflow-hidden rounded-lg rounded-ss-sm shadow-sm">
      {MediaIcon && (
        <div className="bg-muted text-muted-foreground m-1 mb-0 grid h-24 place-items-center rounded-md">
          <MediaIcon className="size-7" aria-hidden />
        </div>
      )}
      <div className="px-2.5 py-2">
        {template.header_type === "text" && template.header_content && (
          <p className="mb-1 text-[12px] font-semibold break-words">{header || template.header_content}</p>
        )}
        <p className="customer-text text-[12px] leading-[17px] break-words whitespace-pre-wrap">{body}</p>
        {template.footer_text && <p className="text-muted-foreground mt-1 text-[10px]">{template.footer_text}</p>}
      </div>
      {(template.buttons ?? []).map((b, i) => {
        const Icon = BUTTON_ICON[b.type] ?? Reply;
        return (
          <div key={i} className="border-border text-primary flex items-center justify-center gap-1.5 border-t px-2 py-1.5 text-[12px] font-medium">
            <Icon className="size-3 shrink-0" aria-hidden />
            <span className="truncate">{b.text}</span>
          </div>
        );
      })}
    </div>
  );
}

/**
 * Whether the agent must type anything before this template goes out:
 * variables, a location, an offer end, a one-time code or carousel card
 * values. A copy-code button alone falls back to its stored example, as
 * before, so it never blocks a one-click send.
 */
function needsInput(n: TemplateSendNeeds): boolean {
  return (
    n.bodyVars.length > 0 ||
    n.headerVarCount > 0 ||
    n.urlButtons.length > 0 ||
    n.location ||
    n.offerExpiration ||
    n.authCode ||
    n.cards.some((c) => c.bodyVars.length > 0 || c.urlButtons.length > 0)
  );
}

interface LocationDraft {
  latitude: string;
  longitude: string;
  name: string;
  address: string;
}
const EMPTY_LOCATION: LocationDraft = { latitude: "", longitude: "", name: "", address: "" };

interface CardDraft {
  body: string[];
  buttonParams: Record<number, string>;
}

/** A coordinate typed into the form, or null when it is not a valid number in range. */
function coordinate(raw: string, limit: number): number | null {
  if (!raw.trim()) return null;
  const n = Number(raw);
  return Number.isFinite(n) && Math.abs(n) <= limit ? n : null;
}

/** `datetime-local` value -> epoch ms in the agent's time zone, or null. */
function localDateTimeMs(raw: string): number | null {
  if (!raw) return null;
  const ms = new Date(raw).getTime();
  return Number.isFinite(ms) ? ms : null;
}

const inputClass =
  "!bg-muted ring-1 ring-black/[0.05] !shadow-none dark:!bg-muted/60 dark:ring-white/[0.06] text-foreground placeholder:text-muted-foreground h-9 rounded-xl border-transparent text-[13px] focus-visible:border-transparent focus-visible:ring-2 focus-visible:ring-primary/45";
/** Apple-style field label: small, uppercase, muted. */
const labelClass = "text-muted-foreground px-1 text-[11px] font-semibold tracking-wide uppercase";

export function TemplatePicker({
  open,
  onOpenChange,
  onSelect,
  numberWabaId,
}: TemplatePickerProps) {
  const t = useTranslations("Inbox.templatePicker");

  const [loaded, setLoaded] = useState<MessageTemplate[]>([]);
  const templates = useMemo(() => loaded.filter((tpl) => templateOnNumber(tpl, numberWabaId)), [loaded, numberWabaId]);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<MessageTemplate | null>(null);
  const [search, setSearch] = useState("");
  // The list's category filter and the row the pointer or keyboard is on (its template fills the phone).
  const [category, setCategory] = useState("ALL");
  const [hovered, setHovered] = useState<string | null>(null);
  const { account } = useAuth();
  const tI = useTranslations("Interactive");
  const [params, setParams] = useState<string[]>([]);
  const [headerText, setHeaderText] = useState<string>("");
  const [buttonParams, setButtonParams] = useState<Record<number, string>>({});
  const [location, setLocation] = useState<LocationDraft>(EMPTY_LOCATION);
  const [offerEnds, setOfferEnds] = useState("");
  const [couponCode, setCouponCode] = useState("");
  const [authCode, setAuthCode] = useState("");
  const [cards, setCards] = useState<CardDraft[]>([]);

  useEffect(() => {
    if (!open) return;

    let cancelled = false;
    (async () => {
      setLoading(true);
      const db = createClient();
      const {
        data: { user },
      } = await db.auth.getUser();

      if (!user) {
        if (!cancelled) {
          setLoaded([]);
          setLoading(false);
        }
        return;
      }

      // Scope by RLS (tenant_read → account_id = app_account_id()), NOT by
      // user_id. Templates are account-owned, so filtering on the caller's
      // user_id hid templates that a teammate created — leaving them unable
      // to send approved templates in a shared account.
      const { data, error } = await db
        .from("message_templates")
        .select("*")
        .eq("status", "APPROVED")
        .order("created_at", { ascending: false });

      if (cancelled) return;
      if (error) {
        console.error("Failed to fetch templates:", error);
        setLoaded([]);
      } else {
        setLoaded((data as MessageTemplate[]) ?? []);
      }
      setLoading(false);
    })();

    return () => {
      cancelled = true;
    };
  }, [open]);

  function resetSelection() {
    setSelected(null);
    setParams([]);
    setHeaderText("");
    setButtonParams({});
    setLocation(EMPTY_LOCATION);
    setOfferEnds("");
    setCouponCode("");
    setAuthCode("");
    setCards([]);
  }

  function handleOpenChange(next: boolean) {
    if (!next) resetSelection();
    onOpenChange(next);
  }

  function pickTemplate(template: MessageTemplate) {
    const picked = templateSendNeeds(template);
    if (!needsInput(picked)) {
      onSelect(template, { body: [] });
      handleOpenChange(false);
      return;
    }
    resetSelection();
    setSelected(template);
    setParams(new Array(picked.bodyVars.length).fill(""));
    setCards(picked.cards.map((c) => ({ body: new Array(c.bodyVars.length).fill(""), buttonParams: {} })));
  }

  const needs = useMemo(
    () => (selected ? templateSendNeeds(selected) : null),
    [selected],
  );
  const lat = coordinate(location.latitude, 90);
  const lng = coordinate(location.longitude, 180);
  const locationValue =
    lat !== null && lng !== null
      ? {
          latitude: lat,
          longitude: lng,
          ...(location.name.trim() ? { name: location.name.trim() } : {}),
          ...(location.address.trim() ? { address: location.address.trim() } : {}),
        }
      : null;
  const offerMs = localDateTimeMs(offerEnds);
  // The server re-checks the end time, so a clock read during render is enough here.
  // eslint-disable-next-line react-hooks/purity
  const offerInPast = offerMs !== null && offerMs <= Date.now();
  const filled = (v: string | undefined) => (v ?? "").trim().length > 0;
  const canConfirm =
    !!selected &&
    !!needs &&
    needs.bodyVars.every((_, i) => filled(params[i])) &&
    (needs.headerVarCount === 0 || filled(headerText)) &&
    needs.urlButtons.every((s) => filled(buttonParams[s.index])) &&
    (!needs.location || !!locationValue) &&
    (!needs.offerExpiration || (offerMs !== null && !offerInPast)) &&
    (!needs.authCode || filled(authCode)) &&
    needs.cards.every(
      (c, ci) =>
        c.bodyVars.every((_, i) => filled(cards[ci]?.body[i])) &&
        c.urlButtons.every((s) => filled(cards[ci]?.buttonParams[s.index])),
    );

  const trimmedButtons = (values: Record<number, string>) =>
    Object.fromEntries(Object.entries(values).map(([k, v]) => [Number(k), v.trim()]));

  function confirm() {
    if (!selected || !needs) return;
    const values: TemplateSendValues = { body: params };
    if (headerText.trim()) values.headerText = headerText.trim();
    if (Object.keys(buttonParams).length > 0) values.buttonParams = trimmedButtons(buttonParams);
    if (needs.location && locationValue) values.location = locationValue;
    if (needs.offerExpiration && offerMs) values.offerExpirationTimeMs = offerMs;
    if (couponCode.trim()) values.couponCode = couponCode.trim();
    if (needs.authCode) values.authCode = authCode.trim();
    if (needs.kind === "carousel") {
      values.cards = cards.map((c) => ({
        body: c.body,
        ...(Object.keys(c.buttonParams).length ? { buttonParams: trimmedButtons(c.buttonParams) } : {}),
      }));
    }
    onSelect(selected, values);
    handleOpenChange(false);
  }

  function updateCard(ci: number, patch: (card: CardDraft) => CardDraft) {
    setCards((prev) => prev.map((c, i) => (i === ci ? patch(c) : c)));
  }

  const categories = [...new Set(templates.map((tpl) => String(tpl.category).toUpperCase()))];
  const query = search.trim().toLowerCase();
  const shown = templates.filter((tpl) =>
    (category === "ALL" || String(tpl.category).toUpperCase() === category) &&
    (!query || `${tpl.name} ${tpl.body_text ?? ""}`.toLowerCase().includes(query)));
  const previewTpl = selected ?? shown.find((tpl) => tpl.id === hovered) ?? shown[0] ?? null;

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="gap-3 sm:max-w-3xl" data-support-area="inbox.composer.template-picker">
        <DialogHeader className="flex-row items-center gap-3 pe-8">
          <span className="bg-primary/12 text-primary grid size-9 shrink-0 place-items-center rounded-xl" aria-hidden>
            <LayoutTemplate className="size-[18px]" />
          </span>
          <div className="min-w-0 space-y-0.5">
            <DialogTitle className="truncate text-[15px] font-semibold text-popover-foreground">
              {selected ? selected.name : t("sendTemplate")}
            </DialogTitle>
            <DialogDescription className="text-[12px] leading-4 text-muted-foreground">
              {selected ? t("fillPlaceholders") : t("pickTemplate")}
            </DialogDescription>
          </div>
        </DialogHeader>

        <div className="@container">
        <div className="flex flex-col gap-4 @2xl:flex-row">
        <div className="min-w-0 flex-1">
        {!selected ? (
          <div className="space-y-2">
            <div className="relative">
              <Search className="text-muted-foreground pointer-events-none absolute top-1/2 start-3 size-4 -translate-y-1/2" aria-hidden />
              <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder={t("searchTemplates")}
                aria-label={t("searchTemplates")} className={cn(inputClass, "ps-9")} />
            </div>
            {categories.length > 1 && (
              <div role="group" aria-label={t("category")} className="bg-muted flex gap-0.5 rounded-[10px] p-0.5">
                {["ALL", ...categories].map((c) => (
                  <button key={c} type="button" aria-pressed={category === c} onClick={() => setCategory(c)}
                    className={cn("h-7 min-w-0 flex-auto truncate rounded-lg px-2 text-[12px] font-medium capitalize transition-colors duration-150 outline-none focus-visible:ring-2 focus-visible:ring-ring/50 pointer-coarse:h-9",
                      category === c ? "bg-card text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground")}>
                    {c === "ALL" ? t("allCategories") : c.toLowerCase()}
                  </button>
                ))}
              </div>
            )}
          <div className="bg-muted ring-1 ring-black/[0.05] dark:bg-muted/60 dark:ring-white/[0.06] divide-border/70 slim-scroll h-[min(340px,calc(64vh-96px))] divide-y overflow-y-auto overscroll-contain rounded-2xl">
            {loading ? (
              <div className="flex items-center justify-center py-8">
                <Loader2 className="h-5 w-5 animate-spin text-primary" />
              </div>
            ) : templates.length === 0 ? (
              <div className="p-6 text-center">
                <p className="text-sm text-popover-foreground">{t("noApprovedTemplates")}</p>
                <p className="mt-1 text-xs text-muted-foreground">
                  {t("noApprovedTemplatesHint")}
                </p>
              </div>
            ) : shown.length === 0 ? (
              <p className="text-muted-foreground p-6 text-center text-[13px]">{t("noTemplateMatches")}</p>
            ) : (
              shown.map((tpl) => (
                <button
                  key={tpl.id}
                  type="button"
                  data-template-row
                  data-active={previewTpl?.id === tpl.id ? "" : undefined}
                  onClick={() => pickTemplate(tpl)}
                  onMouseEnter={() => setHovered(tpl.id)}
                  onFocus={() => setHovered(tpl.id)}
                  className="group hover:bg-black/[0.04] data-active:bg-black/[0.04] focus-visible:bg-black/[0.04] dark:hover:bg-white/[0.05] dark:data-active:bg-white/[0.05] dark:focus-visible:bg-white/[0.05] flex w-full items-center gap-3 px-3 py-2.5 text-start transition-colors duration-100 outline-none"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <p className="truncate text-[13px] font-medium text-popover-foreground">{tpl.name}</p>
                      <span className={cn("shrink-0 rounded-full px-1.5 py-px text-[10px] font-semibold capitalize", CATEGORY_TONE[String(tpl.category).toUpperCase()] ?? "bg-muted text-muted-foreground")}>
                        {String(tpl.category).toLowerCase()}
                      </span>
                      {tpl.language && (
                        <span className="text-muted-foreground shrink-0 text-[10px] font-medium uppercase">{tpl.language.replace("_", "-")}</span>
                      )}
                    </div>
                    <p className="mt-0.5 line-clamp-1 text-[12px] leading-4 text-muted-foreground">{tpl.body_text}</p>
                  </div>
                  <span className="text-primary shrink-0 text-[12px] font-medium opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100">{t("use")}</span>
                </button>
              ))
            )}
          </div>
          </div>
        ) : (
          <div className="slim-scroll -mx-1 max-h-[min(400px,64vh)] space-y-3 overflow-y-auto overscroll-contain px-1">
            {needs?.authCode && (
              <div className="space-y-1">
                <Label htmlFor="tpl-auth-code" className={labelClass}>
                  {t("authCodeLabel")}
                </Label>
                <Input
                  id="tpl-auth-code"
                  value={authCode}
                  maxLength={AUTH_CODE_MAX_LENGTH}
                  autoComplete="off"
                  onChange={(e) => setAuthCode(e.target.value)}
                  placeholder={t("authCodePlaceholder")}
                  className={inputClass}
                />
                <p className="text-[10px] text-muted-foreground">
                  {t("authCodeHint", { max: AUTH_CODE_MAX_LENGTH })}
                </p>
              </div>
            )}
            {needs?.location && (
              <div className="bg-muted ring-1 ring-black/[0.05] dark:bg-muted/60 dark:ring-white/[0.06] space-y-2 rounded-2xl p-2.5">
                <p className={labelClass}>{t("locationTitle")}</p>
                <div className="grid grid-cols-2 gap-2">
                  <div className="space-y-1">
                    <Label htmlFor="tpl-loc-lat" className={labelClass}>{t("latitude")}</Label>
                    <Input
                      id="tpl-loc-lat"
                      inputMode="decimal"
                      value={location.latitude}
                      onChange={(e) => setLocation((l) => ({ ...l, latitude: e.target.value }))}
                      placeholder="37.4847"
                      aria-invalid={!!location.latitude && lat === null}
                      className={inputClass}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="tpl-loc-lng" className={labelClass}>{t("longitude")}</Label>
                    <Input
                      id="tpl-loc-lng"
                      inputMode="decimal"
                      value={location.longitude}
                      onChange={(e) => setLocation((l) => ({ ...l, longitude: e.target.value }))}
                      placeholder="-122.1484"
                      aria-invalid={!!location.longitude && lng === null}
                      className={inputClass}
                    />
                  </div>
                </div>
                {((location.latitude && lat === null) || (location.longitude && lng === null)) && (
                  <p className="text-[10px] text-destructive">{t("locationInvalid")}</p>
                )}
                <Input
                  aria-label={t("locationName")}
                  value={location.name}
                  onChange={(e) => setLocation((l) => ({ ...l, name: e.target.value }))}
                  placeholder={t("locationName")}
                  className={inputClass}
                />
                <Input
                  aria-label={t("locationAddress")}
                  value={location.address}
                  onChange={(e) => setLocation((l) => ({ ...l, address: e.target.value }))}
                  placeholder={t("locationAddress")}
                  className={inputClass}
                />
              </div>
            )}
            {needs?.offerExpiration && (
              <div className="space-y-1">
                <Label htmlFor="tpl-offer-ends" className={labelClass}>
                  {t("offerEndsLabel")}
                </Label>
                <Input
                  id="tpl-offer-ends"
                  type="datetime-local"
                  value={offerEnds}
                  onChange={(e) => setOfferEnds(e.target.value)}
                  aria-invalid={offerInPast}
                  className={inputClass}
                />
                {offerInPast && (
                  <p className="text-[10px] text-destructive">{t("offerEndsPast")}</p>
                )}
              </div>
            )}
            {needs?.couponButtons.map((b) => (
              <div key={`coupon-${b.index}`} className="space-y-1">
                <Label htmlFor="tpl-coupon" className={labelClass}>
                  {t("couponLabel", { text: b.text })}
                </Label>
                <Input
                  id="tpl-coupon"
                  value={couponCode}
                  maxLength={COUPON_CODE_MAX_LENGTH}
                  onChange={(e) => setCouponCode(e.target.value)}
                  placeholder={b.example}
                  className={inputClass}
                />
                <p className="text-[10px] text-muted-foreground">{t("couponHint")}</p>
              </div>
            ))}
            {needs && needs.headerVarCount > 0 && (
              <div className="space-y-1">
                <Label className={labelClass}>
                  {t("headerVarLabel", { var: "{{1}}" })}
                </Label>
                <Input
                  value={headerText}
                  onChange={(e) => setHeaderText(e.target.value)}
                  placeholder={t("headerValuePlaceholder")}
                  className={inputClass}
                />
              </div>
            )}
            {needs?.bodyVars.map((v, i) => (
              <div key={v} className="space-y-1">
                <Label className={labelClass}>{t("bodyVarLabel", { var: `{{${v}}}` })}</Label>
                <Input
                  value={params[i] ?? ""}
                  onChange={(e) => {
                    const next = [...params];
                    next[i] = e.target.value;
                    setParams(next);
                  }}
                  placeholder={t("bodyValuePlaceholder", { val: `{{${v}}}` })}
                  className={inputClass}
                />
              </div>
            ))}
            {needs?.urlButtons.map((slot) => (
              <div key={slot.index} className="space-y-1">
                <Label className={labelClass}>
                  {t("urlButtonVarLabel", { text: slot.text, var: "{{1}}" })}
                </Label>
                <Input
                  value={buttonParams[slot.index] ?? ""}
                  onChange={(e) =>
                    setButtonParams((prev) => ({
                      ...prev,
                      [slot.index]: e.target.value,
                    }))
                  }
                  placeholder={t("urlSuffixValuePlaceholder")}
                  className={inputClass}
                />
                <p className="text-[10px] text-muted-foreground break-all">
                  {t("finalUrl", { url: slot.url.replace(/\{\{1\}\}/g, buttonParams[slot.index] || "{{1}}") })}
                </p>
              </div>
            ))}
            {needs?.cards
              .filter((c) => c.bodyVars.length > 0 || c.urlButtons.length > 0)
              .map((c) => (
                <div key={`card-${c.index}`} className="bg-muted ring-1 ring-black/[0.05] dark:bg-muted/60 dark:ring-white/[0.06] space-y-2 rounded-2xl p-2.5">
                  <p className={labelClass}>
                    {t("cardTitle", { n: c.index + 1 })}
                  </p>
                  {selected.cards?.[c.index]?.body_text && (
                    <p className="customer-text whitespace-pre-wrap text-xs text-muted-foreground">
                      {renderBodyPreview(selected.cards[c.index].body_text, cards[c.index]?.body ?? [])}
                    </p>
                  )}
                  {c.bodyVars.map((v, i) => (
                    <Input
                      key={v}
                      aria-label={t("cardBodyVarLabel", { n: c.index + 1, var: `{{${v}}}` })}
                      value={cards[c.index]?.body[i] ?? ""}
                      onChange={(e) =>
                        updateCard(c.index, (card) => ({
                          ...card,
                          body: card.body.map((x, j) => (j === i ? e.target.value : x)),
                        }))
                      }
                      placeholder={t("bodyValuePlaceholder", { val: `{{${v}}}` })}
                      className={inputClass}
                    />
                  ))}
                  {c.urlButtons.map((slot) => (
                    <Input
                      key={`url-${slot.index}`}
                      aria-label={t("urlButtonVarLabel", { text: slot.text, var: "{{1}}" })}
                      value={cards[c.index]?.buttonParams[slot.index] ?? ""}
                      onChange={(e) =>
                        updateCard(c.index, (card) => ({
                          ...card,
                          buttonParams: { ...card.buttonParams, [slot.index]: e.target.value },
                        }))
                      }
                      placeholder={t("urlSuffixValuePlaceholder")}
                      className={inputClass}
                    />
                  ))}
                </div>
              ))}
          </div>
        )}
        </div>

        {previewTpl && (
          // The phone, as in the other send dialogs: the template as the customer will see it.
          <div className="hidden shrink-0 justify-center @2xl:flex @2xl:w-[264px]">
            <PhoneFrame channel="whatsapp" title={account?.name || tI("phoneBusiness")} subtitle={tI("phoneSubtitle")}
              compact>
              <TemplateBubble
                template={previewTpl}
                header={selected ? headerText : undefined}
                body={selected && needs?.authCode ? t("authPreview") : renderBodyPreview(previewTpl.body_text, selected ? params : [])}
              />
            </PhoneFrame>
          </div>
        )}
        </div>
        </div>

        <DialogFooter className="gap-2">
          {selected ? (
            <>
              <Button
                variant="outline"
                onClick={resetSelection}
                className="rounded-full"
              >
                <ArrowLeft className="h-4 w-4 rtl:-scale-x-100" />
                {t("back")}
              </Button>
              <Button
                disabled={!canConfirm}
                onClick={confirm}
                className="rounded-full"
              >
                {t("send")}
              </Button>
            </>
          ) : (
            <Button
              variant="outline"
              onClick={() => handleOpenChange(false)}
              className="rounded-full"
            >
              {t("cancel")}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
