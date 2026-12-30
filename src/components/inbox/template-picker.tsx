"use client";

import { Fragment, useEffect, useMemo, useState } from "react";
import { createClient } from "@/lib/data/client";
import type { MessageTemplate } from "@/types";
import { templateOnNumber } from "@/components/templates/template-manager-helpers";
import { Button } from "@/components/ui/button";
import { InlineError } from "@/components/ui/inline-error";
import { Input } from "@/components/ui/input";
import { GroupedList, GroupedListField, groupedControl } from "@/components/ui/grouped-list";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  ChevronLeft,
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
import { useWorkspaceChannels } from "@/hooks/use-workspace-channels";
import { PhoneFrame } from "@/components/flows/phone-frame";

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
import { DatePicker } from "@/components/ui/date-picker";
import { isProductTemplateKind } from "@/lib/whatsapp/product-templates";
import { FavouriteToggle } from "./quick-replies/favourite-toggle";
import { NO_STARS, orderTemplates, useTemplateState } from "./template-state";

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
        {template.footer_text && <p className="text-muted-foreground mt-1 text-[12px]">{template.footer_text}</p>}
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
  "!bg-muted ring-1 ring-separator !shadow-none dark:!bg-muted/60 text-foreground placeholder:text-muted-foreground h-9 rounded-xl border-transparent text-[13px] focus-visible:border-transparent focus-visible:ring-2 focus-visible:ring-primary/45";
/** A value typed in a grouped row: no box of its own, at the row's end. */
const rowInput = cn(groupedControl, "h-9 min-w-0 flex-1 px-2 text-end text-[15px] md:text-[15px]");
/** A value on its own line under the label, or in a row with no visible label. */
const stackedInput = cn(groupedControl, "-mx-2 h-9 w-[calc(100%+1rem)] px-2 text-[15px] md:text-[15px]");
/** A template in the list, and its button (the row itself, or beside the star). */
const templateRow = "hover:bg-muted/60 data-active:bg-muted/60 not-first:before:bg-separator relative flex min-h-11 w-full items-center transition-colors duration-100 not-first:before:absolute not-first:before:start-4 not-first:before:end-0 not-first:before:top-0 not-first:before:h-px";
const templateButton = "focus-visible:bg-muted focus-visible:ring-ring/50 active:bg-muted gap-3 px-4 py-2.5 text-start outline-none focus-visible:ring-3 focus-visible:ring-inset";
/** A grouped row without a label, with the same inset hairline as GroupedListField. */
const bareRow = "relative px-4 py-2.5 not-first:before:absolute not-first:before:top-0 not-first:before:end-0 not-first:before:start-4 not-first:before:h-px not-first:before:bg-separator";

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
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [selected, setSelected] = useState<MessageTemplate | null>(null);
  const [search, setSearch] = useState("");
  // The list's category filter and the row the pointer or keyboard is on (its template fills the phone).
  const [category, setCategory] = useState("ALL");
  const [hovered, setHovered] = useState<string | null>(null);
  const { account } = useAuth();
  // A02: the member's starred and recently used templates on top; null while the switch is off.
  const composerTools = useWorkspaceChannels().data?.composerTools === true;
  const { state: mine, inPlace, loading: mineLoading, setStarred } = useTemplateState(composerTools && open);
  const tc = useTranslations("Inbox.composer");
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
        setFailed(true);
      } else {
        setFailed(false);
        // A product template is sent from a campaign only, where its products are chosen.
        setLoaded(((data as MessageTemplate[]) ?? []).filter((x) => !isProductTemplateKind(x.template_kind)));
      }
      setLoading(false);
    })();

    return () => {
      cancelled = true;
    };
  }, [open, attempt]);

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
  const matches = (tpl: MessageTemplate) =>
    (category === "ALL" || String(tpl.category).toUpperCase() === category) &&
    (!query || `${tpl.name} ${tpl.body_text ?? ""}`.toLowerCase().includes(query));
  const rows = (composerTools ? orderTemplates(templates, mine && !inPlace ? mine : NO_STARS) : templates.map((template) => ({ template, section: null }))).filter((row) => matches(row.template));
  const shown = rows.map((row) => row.template);
  // Section titles only when something is starred or was used.
  const sectioned = rows.some((row) => row.section === "starred" || row.section === "recent");
  const sectionTitle = { starred: tc("quickRepliesFavourites"), recent: t("recentlyUsed"), all: t("allTemplates") };
  const previewTpl = selected ?? shown.find((tpl) => tpl.id === hovered) ?? shown[0] ?? null;

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="flex max-h-[90vh] flex-col gap-0 p-0 sm:max-w-3xl" data-support-area="inbox.composer.template-picker">
        <DialogHeader className="flex-row items-center gap-3 px-4 pt-4 pb-3 pe-12">
          <span className="bg-primary/12 text-primary grid size-9 shrink-0 place-items-center rounded-xl" aria-hidden>
            <LayoutTemplate className="size-[18px]" />
          </span>
          <div className="min-w-0 space-y-0.5">
            <DialogTitle className="truncate text-[17px] font-semibold text-popover-foreground">
              {selected ? selected.name : t("sendTemplate")}
            </DialogTitle>
            <DialogDescription className="text-[12px] leading-4 text-muted-foreground">
              {selected ? t("fillPlaceholders") : t("pickTemplate")}
            </DialogDescription>
          </div>
        </DialogHeader>

        <div className="slim-scroll min-h-0 flex-1 overflow-y-auto border-y border-separator bg-muted/40 px-4 py-5">
        <div className="@container">
        <div className="flex flex-col gap-4 @2xl:flex-row">
        <div className="flex min-w-0 flex-1 flex-col">
        {!selected ? (
          <div className="flex flex-1 flex-col gap-2">
            <div className="relative">
              <Search className="text-muted-foreground pointer-events-none absolute top-1/2 start-3 size-4 -translate-y-1/2" aria-hidden />
              <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder={t("searchTemplates")}
                aria-label={t("searchTemplates")} className={cn(inputClass, "ps-9")} />
            </div>
            {categories.length > 1 && (
              <div role="group" aria-label={t("category")} className="bg-muted flex gap-0.5 overflow-x-auto rounded-[10px] p-0.5 ring-1 ring-separator [scrollbar-width:none]">
                {["ALL", ...categories].map((c) => (
                  <button key={c} type="button" aria-pressed={category === c} onClick={() => setCategory(c)}
                    className={cn("h-7 shrink-0 grow whitespace-nowrap rounded-lg px-2.5 text-[12px] font-medium capitalize transition-colors duration-150 outline-none focus-visible:ring-2 focus-visible:ring-ring/50 pointer-coarse:h-9",
                      category === c ? "bg-card text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground")}>
                    {c === "ALL" ? t("allCategories") : c.toLowerCase()}
                  </button>
                ))}
              </div>
            )}
          <div className="bg-grouped-surface border-separator rounded-group slim-scroll h-0 min-h-[min(340px,calc(64vh-96px))] grow overflow-y-auto overscroll-contain border">
            {loading || mineLoading ? (
              <div className="flex items-center justify-center py-8">
                <Loader2 className="h-5 w-5 animate-spin text-primary" />
              </div>
            ) : failed ? (
              <InlineError onRetry={() => setAttempt((n) => n + 1)} />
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
              rows.map(({ template: tpl, section }, index) => {
                const active = previewTpl?.id === tpl.id ? "" : undefined;
                const row = {
                  type: "button" as const,
                  onClick: () => pickTemplate(tpl),
                  onMouseEnter: () => setHovered(tpl.id),
                  onFocus: () => setHovered(tpl.id),
                };
                const content = (
                  <>
                    <div className="min-w-0 flex-1">
                      <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
                        <p className="truncate text-[15px] font-medium text-popover-foreground">{tpl.name}</p>
                        <span className="bg-muted text-muted-foreground shrink-0 rounded-full px-1.5 py-px text-[12px] font-medium capitalize">
                          {String(tpl.category).toLowerCase()}
                        </span>
                        {tpl.language && (
                          <span className="text-muted-foreground shrink-0 text-[12px] font-medium">{tpl.language.replace("_", "-")}</span>
                        )}
                      </div>
                      <p className="mt-0.5 line-clamp-1 text-[12px] leading-4 text-muted-foreground">{tpl.body_text}</p>
                    </div>
                    {/* The word, not an arrow: a template without variables is sent on this click. */}
                    <span className="text-primary shrink-0 text-[12px] font-medium">{t("use")}</span>
                  </>
                );
                if (!section)
                  return (
                    <button key={tpl.id} {...row} data-template-row data-active={active} className={cn(templateRow, templateButton)}>
                      {content}
                    </button>
                  );
                return (
                  <Fragment key={tpl.id}>
                    {sectioned && section !== rows[index - 1]?.section && (
                      <h3 className="text-muted-foreground px-4 pt-3 pb-1 text-xs font-semibold">{sectionTitle[section]}</h3>
                    )}
                    {/* The star is beside the row's button, never inside it. */}
                    <div data-template-row data-active={active} className={cn(templateRow, "pe-2")}>
                      <button {...row} className={cn(templateButton, "flex min-h-11 min-w-0 flex-1 items-center")}>{content}</button>
                      {mine && (
                        <FavouriteToggle favourite={mine.starred.includes(tpl.id)} title={tpl.name} onToggle={(next) => void setStarred(tpl.id, next)}
                          className="size-9 rounded-full pointer-coarse:size-11" />
                      )}
                    </div>
                  </Fragment>
                );
              })
            )}
          </div>
          </div>
        ) : (
          <div className="space-y-6">
            {needs?.authCode && (
              <GroupedList footer={t("authCodeHint", { max: AUTH_CODE_MAX_LENGTH })}>
                <GroupedListField stacked htmlFor="tpl-auth-code" label={t("authCodeLabel")}>
                  <Input
                    id="tpl-auth-code"
                    value={authCode}
                    maxLength={AUTH_CODE_MAX_LENGTH}
                    autoComplete="off"
                    onChange={(e) => setAuthCode(e.target.value)}
                    placeholder={t("authCodePlaceholder")}
                    className={stackedInput}
                  />
                </GroupedListField>
              </GroupedList>
            )}
            {needs?.location && (
              <GroupedList
                header={t("locationTitle")}
                footer={((location.latitude && lat === null) || (location.longitude && lng === null)) ? (
                  <span className="text-destructive">{t("locationInvalid")}</span>
                ) : undefined}
              >
                <GroupedListField htmlFor="tpl-loc-lat" label={t("latitude")}>
                  <Input
                    id="tpl-loc-lat"
                    inputMode="decimal"
                    value={location.latitude}
                    onChange={(e) => setLocation((l) => ({ ...l, latitude: e.target.value }))}
                    placeholder="37.4847"
                    aria-invalid={!!location.latitude && lat === null}
                    className={rowInput}
                  />
                </GroupedListField>
                <GroupedListField htmlFor="tpl-loc-lng" label={t("longitude")}>
                  <Input
                    id="tpl-loc-lng"
                    inputMode="decimal"
                    value={location.longitude}
                    onChange={(e) => setLocation((l) => ({ ...l, longitude: e.target.value }))}
                    placeholder="-122.1484"
                    aria-invalid={!!location.longitude && lng === null}
                    className={rowInput}
                  />
                </GroupedListField>
                <div className={bareRow}>
                  <Input
                    aria-label={t("locationName")}
                    value={location.name}
                    onChange={(e) => setLocation((l) => ({ ...l, name: e.target.value }))}
                    placeholder={t("locationName")}
                    className={stackedInput}
                  />
                </div>
                <div className={bareRow}>
                  <Input
                    aria-label={t("locationAddress")}
                    value={location.address}
                    onChange={(e) => setLocation((l) => ({ ...l, address: e.target.value }))}
                    placeholder={t("locationAddress")}
                    className={stackedInput}
                  />
                </div>
              </GroupedList>
            )}
            {needs?.offerExpiration && (
              <GroupedList footer={offerInPast ? <span className="text-destructive">{t("offerEndsPast")}</span> : undefined}>
                <GroupedListField stacked htmlFor="tpl-offer-ends" label={t("offerEndsLabel")}>
                  <DatePicker id="tpl-offer-ends" time label={t("offerEndsLabel")} value={offerEnds} onChange={(v) => setOfferEnds(v)} invalid={offerInPast} variant="field" />
                </GroupedListField>
              </GroupedList>
            )}
            {needs?.couponButtons.map((b) => (
              <GroupedList key={`coupon-${b.index}`} footer={t("couponHint")}>
                <GroupedListField stacked htmlFor="tpl-coupon" label={t("couponLabel", { text: b.text })}>
                  <Input
                    id="tpl-coupon"
                    value={couponCode}
                    maxLength={COUPON_CODE_MAX_LENGTH}
                    onChange={(e) => setCouponCode(e.target.value)}
                    placeholder={b.example}
                    className={stackedInput}
                  />
                </GroupedListField>
              </GroupedList>
            ))}
            {needs && (needs.headerVarCount > 0 || needs.bodyVars.length > 0) && (
              <GroupedList>
                {needs.headerVarCount > 0 && (
                  <GroupedListField label={t("headerVarLabel", { var: "{{1}}" })}>
                    <Input
                      value={headerText}
                      onChange={(e) => setHeaderText(e.target.value)}
                      placeholder={t("headerValuePlaceholder")}
                      className={rowInput}
                    />
                  </GroupedListField>
                )}
                {needs.bodyVars.map((v, i) => (
                  <GroupedListField key={v} label={t("bodyVarLabel", { var: `{{${v}}}` })}>
                    <Input
                      value={params[i] ?? ""}
                      onChange={(e) => {
                        const next = [...params];
                        next[i] = e.target.value;
                        setParams(next);
                      }}
                      placeholder={t("bodyValuePlaceholder", { val: `{{${v}}}` })}
                      className={rowInput}
                    />
                  </GroupedListField>
                ))}
              </GroupedList>
            )}
            {needs?.urlButtons.map((slot) => (
              <GroupedList key={slot.index} footer={
                <span className="break-all">
                  {t("finalUrl", { url: slot.url.replace(/\{\{1\}\}/g, buttonParams[slot.index] || "{{1}}") })}
                </span>
              }>
                <GroupedListField stacked label={t("urlButtonVarLabel", { text: slot.text, var: "{{1}}" })}>
                  <Input
                    value={buttonParams[slot.index] ?? ""}
                    onChange={(e) =>
                      setButtonParams((prev) => ({
                        ...prev,
                        [slot.index]: e.target.value,
                      }))
                    }
                    placeholder={t("urlSuffixValuePlaceholder")}
                    className={stackedInput}
                  />
                </GroupedListField>
              </GroupedList>
            ))}
            {needs?.cards
              .filter((c) => c.bodyVars.length > 0 || c.urlButtons.length > 0)
              .map((c) => (
                <GroupedList key={`card-${c.index}`} header={t("cardTitle", { n: c.index + 1 })}>
                  {selected.cards?.[c.index]?.body_text && (
                    <p className={cn(bareRow, "customer-text text-muted-foreground text-[13px] break-words whitespace-pre-wrap")}>
                      {renderBodyPreview(selected.cards[c.index].body_text, cards[c.index]?.body ?? [])}
                    </p>
                  )}
                  {c.bodyVars.map((v, i) => (
                    <div key={v} className={bareRow}>
                      <Input
                        aria-label={t("cardBodyVarLabel", { n: c.index + 1, var: `{{${v}}}` })}
                        value={cards[c.index]?.body[i] ?? ""}
                        onChange={(e) =>
                          updateCard(c.index, (card) => ({
                            ...card,
                            body: card.body.map((x, j) => (j === i ? e.target.value : x)),
                          }))
                        }
                        placeholder={t("bodyValuePlaceholder", { val: `{{${v}}}` })}
                        className={stackedInput}
                      />
                    </div>
                  ))}
                  {c.urlButtons.map((slot) => (
                    <div key={`url-${slot.index}`} className={bareRow}>
                      <Input
                        aria-label={t("urlButtonVarLabel", { text: slot.text, var: "{{1}}" })}
                        value={cards[c.index]?.buttonParams[slot.index] ?? ""}
                        onChange={(e) =>
                          updateCard(c.index, (card) => ({
                            ...card,
                            buttonParams: { ...card.buttonParams, [slot.index]: e.target.value },
                          }))
                        }
                        placeholder={t("urlSuffixValuePlaceholder")}
                        className={stackedInput}
                      />
                    </div>
                  ))}
                </GroupedList>
              ))}
          </div>
        )}
        </div>

        {previewTpl && (
          // The phone, as in the other send dialogs: the template as the customer will see it.
          <div className="hidden shrink-0 justify-center @2xl:sticky @2xl:top-0 @2xl:flex @2xl:w-[264px] @2xl:self-start">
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
        </div>

        <DialogFooter className="mx-0 mb-0 flex-row flex-wrap justify-end gap-2 border-t-0">
          {selected ? (
            <>
              <Button
                variant="outline"
                onClick={resetSelection}
                className="rounded-full"
              >
                <ChevronLeft className="h-4 w-4 rtl:-scale-x-100" />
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
