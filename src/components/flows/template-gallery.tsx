"use client";

import { AiSparkles } from '@/components/ui/ai-sparkles';
import { useId, useMemo, useState, type ComponentType, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import {
    ChevronLeft,
  AtSign,
  BellRing,
  CalendarCheck,
  CalendarDays,
  ChefHat,
  CreditCard,
  FileText,
  Gift,
  GraduationCap,
  HelpCircle,
  Home,
  Landmark,
  Laptop,
  Leaf,
  LifeBuoy,
  Link,
  ListChecks,
  Luggage,
  Mail,
  MapPin,
  MessageCircle,
  MessageSquare,
  Package,
  PartyPopper,
  Plane,
  RotateCcw,
  School,
  Scissors,
  Search,
  ShieldCheck,
  ShoppingBag,
  ShoppingCart,
  Signpost,
  Sparkles,
  Split,
  Star,
  StickyNote,
  Stethoscope,
  Ticket,
  UserPlus,
  UtensilsCrossed,
  Video,
  Workflow,
  Zap,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { OptionSelect } from "@/components/ui/option-select";
import { cn } from "@/lib/utils";
import type { FlowTemplateMeta, TemplateGoal, TemplateTrigger } from "@/lib/flows/types";
import type { PreviewMessage } from "@/lib/flows/preview";
import { PhoneThread } from "./flow-preview";
import { PhoneFrame, type PhoneChannel } from "./phone-frame";

/** Shallow card data served by GET /api/flows/templates. */
export interface TemplateSummary {
  slug: string;
  name: string;
  description: string;
  icon: string;
  category: string;
  /** Set by the server for categories the gallery has no label of its own for (the Instagram starters). */
  category_label?: string;
  trigger_type: string;
  node_count: number;
  /** The channel sections the template can be created in. */
  channels?: string[];
  /** Stage 5: gallery filters, Recommended row and detail view (the Instagram starters). */
  meta?: FlowTemplateMeta;
  business_value?: string;
  how_it_works?: string;
  /** Canvas notes the new flow starts with. */
  note_count?: number;
  /** What a customer sees first (the bot's opening messages), for the detail view's phone. */
  preview?: PreviewMessage[];
}

const ICONS: Record<string, ComponentType<{ className?: string }>> = {
  AtSign, BellRing, CalendarCheck, CalendarDays, ChefHat, Gift, GraduationCap, HelpCircle, Home, Landmark, Laptop, Leaf,
  LifeBuoy, Link, ListChecks, Luggage, Mail, MapPin, MessageCircle, MessageSquare, Package, PartyPopper, Plane, RotateCcw,
  School, Scissors, ShieldCheck, ShoppingBag, ShoppingCart, Signpost, Sparkles, Split, Star, Stethoscope, Ticket, UserPlus,
  UtensilsCrossed, Video,
};

// Mirrors FLOW_TEMPLATE_CATEGORIES in src/lib/flows/templates.ts (not
// imported: that module pulls the server message catalogue). Unknown
// categories sort after these.
const CATEGORY_ORDER = [
  "general", "journeys", "retail", "food", "health", "education", "real_estate",
  "travel", "finance", "beauty", "events", "services",
  "instagram_comments", "instagram_growth", "instagram_stories", "instagram_dms",
];

// Mirrors TEMPLATE_GOALS and TEMPLATE_TRIGGERS in src/lib/flows/types.ts.
const GOALS: readonly TemplateGoal[] = ["grow_followers", "engage_audience", "drive_traffic"];
const TRIGGERS: readonly TemplateTrigger[] = ["post_comment", "dm", "story_reply", "live_comment"];

/** The rail's filter: everything, one goal or one trigger. */
export type GalleryFilter = { kind: "all" } | { kind: "goal"; value: TemplateGoal } | { kind: "trigger"; value: TemplateTrigger };

/** Whether a template shows under a filter and a search text (name or description). */
export function matchesGalleryFilter(template: TemplateSummary, filter: GalleryFilter, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (needle && !template.name.toLowerCase().includes(needle) && !template.description.toLowerCase().includes(needle)) return false;
  if (filter.kind === "goal") return !!template.meta?.goals.includes(filter.value);
  if (filter.kind === "trigger") return template.meta?.trigger === filter.value;
  return true;
}

/** Whether a template carries the Instagram gallery's metadata (the Stage 5 starters). */
const instagramStarter = (template: TemplateSummary) =>
  !!template.meta && !(template.channels?.length && template.channels.every((channel) => channel === "whatsapp"));

/**
 * The template chooser. Where Instagram starters (Stage 5) are offered, the
 * gallery gets a filter rail (all, by goal, by trigger), a Recommended row,
 * Quick / Flow labels and a detail view before install. WhatsApp keeps the
 * category chips, with its starters (UI redesign, phase 3) first and a
 * Details view for each.
 */
export function TemplateGallery({
  templates,
  creating,
  onUse,
}: {
  templates: TemplateSummary[];
  creating: boolean;
  onUse: (slug: string) => void;
}) {
  return templates.some(instagramStarter)
    ? <FilteredGallery templates={templates} creating={creating} onUse={onUse} />
    : <CategoryGallery templates={templates} creating={creating} onUse={onUse} />;
}

function FilteredGallery({ templates, creating, onUse }: { templates: TemplateSummary[]; creating: boolean; onUse: (slug: string) => void }) {
  const t = useTranslations("StarterFlows.instagram5");
  const searchId = useId();
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<GalleryFilter>({ kind: "all" });
  const [detail, setDetail] = useState<TemplateSummary | null>(null);

  const visible = useMemo(() => templates.filter((template) => matchesGalleryFilter(template, filter, query)), [templates, filter, query]);
  const showRecommended = filter.kind === "all" && !query.trim();
  const recommended = showRecommended ? visible.filter((template) => template.meta?.recommended).slice(0, 3) : [];
  const rest = visible.filter((template) => !recommended.includes(template));

  if (detail) {
    return <TemplateDetail template={detail} creating={creating} onBack={() => setDetail(null)} onUse={() => onUse(detail.slug)} />;
  }

  const railButton = (key: string, label: string, active: boolean, next: GalleryFilter) => (
    <button
      key={key}
      type="button"
      aria-pressed={active}
      onClick={() => setFilter(next)}
      className={cn(
        "w-full rounded-lg px-2.5 py-1.5 text-left text-[13px] transition-colors duration-150",
        active ? "bg-primary/10 font-medium text-primary" : "text-muted-foreground hover:bg-muted hover:text-foreground",
      )}
    >
      {label}
    </button>
  );
  const same = (a: GalleryFilter, b: GalleryFilter) => a.kind === b.kind && (a.kind === "all" || (a as { value: string }).value === (b as { value: string }).value);

  return (
    <div data-support-area="automation.new.template-gallery" className="flex flex-col gap-4 md:flex-row">
      <nav aria-label={t("galleryTitle")} className="shrink-0 space-y-3 md:w-48">
        {railButton("all", t("allTemplates"), filter.kind === "all", { kind: "all" })}
        <div>
          <p className="px-2.5 pb-1 text-xs font-semibold text-muted-foreground">{t("byGoal")}</p>
          {GOALS.map((goal) => railButton(`goal:${goal}`, t(`goals.${goal}`), same(filter, { kind: "goal", value: goal }), { kind: "goal", value: goal }))}
        </div>
        <div>
          <p className="px-2.5 pb-1 text-xs font-semibold text-muted-foreground">{t("byTrigger")}</p>
          {TRIGGERS.map((trigger) =>
            railButton(`trigger:${trigger}`, t(`triggers.${trigger}`), same(filter, { kind: "trigger", value: trigger }), { kind: "trigger", value: trigger }))}
        </div>
      </nav>

      <div className="min-w-0 flex-1 space-y-4">
        <div className="relative">
          <label htmlFor={searchId} className="sr-only">{t("searchPlaceholder")}</label>
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input id={searchId} type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t("searchPlaceholder")} className="h-9 rounded-xl border-transparent bg-muted pl-9 shadow-none" />
        </div>

        {recommended.length > 0 && (
          <section aria-label={t("recommended")} className="space-y-2">
            <h3 className="text-[13px] font-semibold text-foreground">{t("recommended")}</h3>
            <div className="grid grid-cols-1 gap-3 lg:grid-cols-3">
              {recommended.map((template) => <TemplateCard key={template.slug} template={template} large onOpen={() => setDetail(template)} />)}
            </div>
          </section>
        )}

        {rest.length > 0 ? (
          <section aria-label={showRecommended ? t("more") : t("galleryTitle")} className="space-y-2">
            {recommended.length > 0 && <h3 className="text-[13px] font-semibold text-foreground">{t("more")}</h3>}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {rest.map((template) => <TemplateCard key={template.slug} template={template} onOpen={() => setDetail(template)} />)}
            </div>
          </section>
        ) : recommended.length === 0 ? (
          <NoResults />
        ) : null}
      </div>
    </div>
  );
}

function NoResults() {
  const t = useTranslations("Flows.gallery");
  return (
    <p className="rounded-xl border border-border px-6 py-10 text-center text-sm text-muted-foreground" role="status">
      {t("noResults")}
    </p>
  );
}

function KindLabel({ template }: { template: TemplateSummary }) {
  const t = useTranslations("StarterFlows.instagram5");
  if (!template.meta) return null;
  const Icon = template.meta.kind === "quick" ? Zap : Workflow;
  return (
    <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
      <Icon className="h-3 w-3" aria-hidden />
      {t(`kinds.${template.meta.kind}`)}
    </span>
  );
}

function UsesAiBadge() {
  const t = useTranslations("StarterFlows.instagram5");
  return (
    <span className="inline-flex items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 text-[11px] font-medium text-primary">
      <AiSparkles className="h-3 w-3" aria-hidden />
      {t("usesAi")}
    </span>
  );
}

function TemplateCard({ template, large = false, onOpen }: { template: TemplateSummary; large?: boolean; onOpen: () => void }) {
  const Icon = ICONS[template.icon] ?? FileText;
  return (
    <button
      type="button"
      onClick={onOpen}
      data-template={template.slug}
      className={cn(
        "flex flex-col items-start gap-1.5 rounded-xl border border-border bg-card p-3.5 text-left transition-[border-color,background-color,transform] duration-150 hover:border-primary hover:bg-muted/50 active:scale-[.985] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
      )}
    >
      <div className="flex w-full items-start justify-between gap-2">
        <span className={cn("inline-flex shrink-0 items-center justify-center rounded-[10px] bg-primary/10 text-primary", large ? "h-10 w-10" : "h-[34px] w-[34px]")}>
          <Icon className={large ? "h-5 w-5" : "h-4 w-4"} />
        </span>
        {template.meta?.uses_ai && <UsesAiBadge />}
      </div>
      <span className="mt-1 line-clamp-2 text-sm font-semibold text-popover-foreground">{template.name}</span>
      <span className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">{template.description}</span>
      <div className="mt-auto pt-1">
        <KindLabel template={template} />
      </div>
    </button>
  );
}

/** What a template does, before it is installed: its story on the left, its opening messages on a phone. */
function TemplateDetail({ template, creating, onBack, onUse }: {
  template: TemplateSummary; creating: boolean; onBack: () => void; onUse: () => void;
}) {
  const t = useTranslations("StarterFlows.instagram5");
  const tPreview = useTranslations("Flows.builder.preview");
  const tRow = useTranslations("Flows.listRow");
  const tChannel = useTranslations("Inbox.channel");
  const Icon = ICONS[template.icon] ?? FileText;
  const meta = template.meta;
  // An Instagram-only template shows Instagram Direct; anything WhatsApp can run shows WhatsApp.
  const channel: PhoneChannel = template.channels?.length && !template.channels.includes("whatsapp") ? "instagram" : "whatsapp";
  return (
    <div className="slim-scroll grid min-h-0 flex-1 grid-cols-1 gap-6 overflow-y-auto md:grid-cols-[minmax(0,1fr)_auto]" data-template-detail={template.slug}>
      <div className="flex min-w-0 flex-col gap-4">
        <button type="button" onClick={onBack}
          className="inline-flex w-fit items-center gap-1 rounded-md text-[13px] font-medium text-primary hover:underline focus-visible:outline-2 focus-visible:outline-primary">
          <ChevronLeft className="h-4 w-4" aria-hidden />{t("back")}
        </button>
        <div className="slim-scroll min-h-0 space-y-4 md:max-h-[30rem] md:overflow-y-auto md:pr-2">
          <p className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
            <Icon className="h-4 w-4 text-primary" aria-hidden />{tChannel(channel)}
          </p>
          <div>
            <h3 className="text-xl font-bold tracking-tight text-popover-foreground text-balance">{template.name}</h3>
            <p className="mt-1 text-sm text-muted-foreground">{template.description}</p>
          </div>
          {meta && (
            <ul className="flex flex-wrap gap-1.5 text-[11px] text-muted-foreground">
              <li className="rounded-full bg-muted px-2 py-0.5"><KindLabel template={template} /> · {t(`levels.${meta.level}`)}</li>
              <li className="rounded-full bg-muted px-2 py-0.5">{meta.trigger ? t(`triggers.${meta.trigger}`) : tRow.has(`triggerTypes.${template.trigger_type}`) && template.trigger_type !== "manual" ? tRow(`triggerTypes.${template.trigger_type}`) : t("noTrigger")}</li>
              {meta.goals.map((goal) => <li key={goal} className="rounded-full border border-border px-2 py-0.5">{t(`goals.${goal}`)}</li>)}
              {meta.uses_ai && <li className="inline-flex items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 text-primary"><AiSparkles className="h-3 w-3" aria-hidden />{t("usesAi")}</li>}
              {meta.needs_payments && <li className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5"><CreditCard className="h-3 w-3" aria-hidden />{t("needsPayments")}</li>}
            </ul>
          )}
          {template.business_value && (
            <section>
              <h4 className="text-base font-semibold text-popover-foreground">{t("businessValue")}</h4>
              <p className="mt-1 text-sm leading-relaxed text-muted-foreground">{template.business_value}</p>
            </section>
          )}
          {template.how_it_works && (
            <section>
              <h4 className="text-base font-semibold text-popover-foreground">{t("howItWorks")}</h4>
              <p className="mt-1 whitespace-pre-line text-sm leading-relaxed text-muted-foreground">{template.how_it_works}</p>
            </section>
          )}
          <p className="text-xs text-muted-foreground">{t("steps", { count: template.node_count })}</p>
          {(template.note_count ?? 0) > 0 && (
            <p className="flex gap-1.5 text-xs text-muted-foreground">
              <StickyNote className="mt-0.5 h-3 w-3 shrink-0" aria-hidden />
              {t("notes", { count: template.note_count ?? 0 })}
            </p>
          )}
        </div>
        <div className="mt-auto flex flex-col gap-2">
          <Button size="lg" className="w-full" disabled={creating} onClick={onUse}>
            {t("install")}
          </Button>
        </div>
      </div>
      {/* The phone on a drawing-board grid, as the customer would first see the flow. */}
      <div className="template-phone-stage flex items-center justify-center rounded-xl p-5" data-testid="template-phone">
        <PhoneFrame channel={channel} title={tPreview("phoneBusiness")} subtitle={channel === "instagram" ? tPreview("phoneSubtitleInstagram") : tPreview("phoneSubtitleWhatsapp")}
          className="w-[252px]">
          {(template.preview ?? []).length === 0
            ? <p className="px-4 py-8 text-center text-xs opacity-60">{tPreview("phoneNoMessages")}</p>
            : <PhoneThread messages={template.preview!} channel={channel} t={tPreview} />}
        </PhoneFrame>
      </div>
    </div>
  );
}

function CategoryGallery({ templates, creating, onUse }: { templates: TemplateSummary[]; creating: boolean; onUse: (slug: string) => void }) {
  const t = useTranslations("Flows.gallery");
  const searchId = useId();
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<string | null>(null);
  const [detail, setDetail] = useState<TemplateSummary | null>(null);

  const categories = useMemo(() => {
    const present = [...new Set(templates.map((template) => template.category))];
    const rank = (c: string) => (CATEGORY_ORDER.includes(c) ? CATEGORY_ORDER.indexOf(c) : CATEGORY_ORDER.length);
    return present.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  }, [templates]);

  // Starters (they carry gallery metadata) lead the list; the rest keep their order.
  const visible = useMemo(
    () => templates
      .filter((template) => (category === null || template.category === category) && matchesGalleryFilter(template, { kind: "all" }, query))
      .sort((a, b) => Number(!!b.meta) - Number(!!a.meta)),
    [templates, query, category],
  );

  if (detail) {
    return <TemplateDetail template={detail} creating={creating} onBack={() => setDetail(null)} onUse={() => onUse(detail.slug)} />;
  }

  const label = (c: string) =>
    t.has(`categories.${c}`) ? t(`categories.${c}`) : templates.find((template) => template.category === c)?.category_label ?? c;
  const chip = (value: string | null, text: string) => (
    <button
      key={value ?? "__all"}
      type="button"
      aria-pressed={category === value}
      onClick={() => setCategory(value)}
      className={cn(
        "h-8 rounded-full border px-3 text-[13px] transition-colors duration-150",
        category === value
          ? "border-transparent bg-primary/10 font-semibold text-primary"
          : "border-border bg-card text-muted-foreground hover:bg-muted hover:text-foreground",
      )}
    >
      {text}
    </button>
  );

  return (
    <div className="space-y-3">
      <div className="relative">
        <label htmlFor={searchId} className="sr-only">
          {t("searchLabel")}
        </label>
        <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
        <Input
          id={searchId}
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t("searchPlaceholder")}
          className="h-9 rounded-xl border-transparent bg-muted pl-9 shadow-none"
        />
      </div>

      {categories.length > 1 && (
        <div role="group" aria-label={t("categoriesLabel")} className="flex flex-wrap gap-1.5">
          {chip(null, t("all"))}
          {categories.map((c) => chip(c, label(c)))}
        </div>
      )}

      {visible.length === 0 ? (
        <NoResults />
      ) : (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {visible.map((template) => {
            const Icon = ICONS[template.icon] ?? FileText;
            return (
              <div
                key={template.slug}
                className="flex flex-col gap-2 rounded-xl border border-border bg-card p-3.5 text-left transition-colors duration-150 hover:border-primary"
              >
                <div className="flex items-start justify-between gap-2">
                  <span className="inline-flex h-[34px] w-[34px] shrink-0 items-center justify-center rounded-[10px] bg-primary/10 text-primary">
                    <Icon className="h-4 w-4" />
                  </span>
                  {template.meta?.uses_ai ? <UsesAiBadge /> : <span className="text-[11px] text-muted-foreground">{label(template.category)}</span>}
                </div>
                <span className="text-sm font-semibold text-popover-foreground">{template.name}</span>
                <span className="text-xs leading-relaxed text-muted-foreground">{template.description}</span>
                <div className="mt-auto flex items-center justify-between gap-2 border-t border-border pt-2">
                  {template.meta ? (
                    <Button size="sm" variant="ghost" className="-ml-2" onClick={() => setDetail(template)} aria-label={`${t("details")}: ${template.name}`}>
                      {t("details")}
                    </Button>
                  ) : (
                    <span className="text-[11px] text-muted-foreground">
                      {t("nodeCount", { count: template.node_count })}
                    </span>
                  )}
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={creating}
                    onClick={() => onUse(template.slug)}
                    aria-label={`${t("useThis")}: ${template.name}`}
                  >
                    {t("useThis")}
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- Automation gallery

/** A card that is not a flow template: a rule template, created on its own page. Always "Quick". */
export interface QuickCard {
  id: string;
  name: string;
  description: string;
  icon: ComponentType<{ className?: string }>;
  /** Its trigger type (an automation trigger), for the trigger filter. */
  trigger: string;
  goals: TemplateGoal[];
  onUse: () => void;
}

/** One card of the New automation gallery: a flow template or a quick (rule) card. */
export type GalleryEntry =
  | { type: "template"; key: string; name: string; description: string; kind: "quick" | "flow"; trigger: string; goals: string[]; category: string; template: TemplateSummary }
  | { type: "quick"; key: string; name: string; description: string; kind: "quick"; trigger: string; goals: string[]; category: null; card: QuickCard };

export function galleryEntries(templates: readonly TemplateSummary[], quick: readonly QuickCard[]): GalleryEntry[] {
  const fromTemplates: GalleryEntry[] = templates.map((template) => ({
    type: "template", key: `template:${template.slug}`, name: template.name, description: template.description,
    kind: template.meta?.kind ?? "flow", trigger: template.trigger_type, goals: template.meta?.goals ?? [], category: template.category, template,
  }));
  const fromQuick: GalleryEntry[] = quick.map((card) => ({
    type: "quick", key: `quick:${card.id}`, name: card.name, description: card.description, kind: "quick",
    trigger: card.trigger, goals: card.goals, category: null, card,
  }));
  // Recommended starters first, then the rest with gallery metadata, then the quick cards and the older templates.
  const rank = (entry: GalleryEntry) =>
    entry.type === "template" ? (entry.template.meta?.recommended ? 0 : entry.template.meta ? 1 : 3) : 2;
  return [...fromTemplates, ...fromQuick].map((entry, index) => ({ entry, index }))
    .sort((a, b) => rank(a.entry) - rank(b.entry) || a.index - b.index).map(({ entry }) => entry);
}

/** The gallery's filters: a goal ('goal:<goal>') or a use case ('category:<category>'), a trigger type, and the search text. */
export interface GalleryFilters {
  goal: string;
  trigger: string;
  query: string;
}

export function entryMatches(entry: GalleryEntry, filters: GalleryFilters): boolean {
  const needle = filters.query.trim().toLowerCase();
  if (needle && !entry.name.toLowerCase().includes(needle) && !entry.description.toLowerCase().includes(needle)) return false;
  if (filters.trigger !== "all" && entry.trigger !== filters.trigger) return false;
  if (filters.goal.startsWith("goal:") && !entry.goals.includes(filters.goal.slice(5))) return false;
  if (filters.goal.startsWith("category:") && entry.category !== filters.goal.slice(9)) return false;
  return true;
}

/**
 * New automation's gallery, laid out as ManyChat's: a rail (All templates, By goal, By trigger)
 * beside a search box, a Recommended row (the guided setups and recommended starters) and the
 * rest of the cards, each labelled Quick or Flow. `leading` (the "Start from scratch" card)
 * always comes first in the grid. On a phone the rail folds into two dropdowns. A template with
 * gallery details opens its detail view (story and phone preview) before it is used.
 */
export function AutomationGallery({ templates, quick, creating, onUse, leading, featured = [], onDetailChange, onBack, initialQuery = "", initialDetail = null }: {
  templates: TemplateSummary[];
  quick: QuickCard[];
  creating: boolean;
  onUse: (slug: string) => void;
  /** A card shown first in the grid (the old "Start from scratch" card); the start screen has its own now. */
  leading?: ReactNode;
  /** A Back link above the search, to the New automation start screen. */
  onBack?: () => void;
  /** The search typed on the start screen, carried over. */
  initialQuery?: string;
  /** A template picked on the start screen: open straight on its details. */
  initialDetail?: TemplateSummary | null;
  /** Guided setups shown first under Recommended (Instagram's step-by-step setups). */
  featured?: QuickCard[];
  /** The detail view opened (true) or closed: the dialog hides its own extras meanwhile. */
  onDetailChange?: (open: boolean) => void;
}) {
  const t = useTranslations("Flows.gallery");
  const tStarter = useTranslations("StarterFlows.instagram5");
  const tNew = useTranslations("AutomationList.gallery");
  const tRow = useTranslations("Flows.listRow");
  const tRules = useTranslations("Automations.builder.triggers");
  const searchId = useId();
  const [filters, setFilters] = useState<GalleryFilters>({ goal: "all", trigger: "all", query: initialQuery });
  const [detail, setDetailState] = useState<TemplateSummary | null>(initialDetail);
  const setDetail = (next: TemplateSummary | null) => { setDetailState(next); onDetailChange?.(next !== null); };
  const entries = useMemo(() => galleryEntries(templates, quick), [templates, quick]);
  const visible = useMemo(() => entries.filter((entry) => entryMatches(entry, filters)), [entries, filters]);

  if (detail) {
    // Opened from the start screen: Back returns there, not to the full list.
    const back = initialDetail && detail === initialDetail && onBack ? onBack : () => setDetail(null);
    return <TemplateDetail template={detail} creating={creating} onBack={back} onUse={() => onUse(detail.slug)} />;
  }

  const goals = GOALS.filter((goal) => entries.some((entry) => entry.goals.includes(goal)));
  const categories = [...new Set(entries.flatMap((entry) => (entry.category && t.has(`categories.${entry.category}`) ? [entry.category] : [])))]
    .sort((a, b) => CATEGORY_ORDER.indexOf(a) - CATEGORY_ORDER.indexOf(b));
  const triggers = [...new Set(entries.map((entry) => entry.trigger))];
  const triggerLabel = (type: string) =>
    tRow.has(`triggerTypes.${type}`) ? tRow(`triggerTypes.${type}`) : tRules.has(`${type}.label`) ? tRules(`${type}.label`) : type;
  const set = (patch: Partial<GalleryFilters>) => setFilters((current) => ({ ...current, ...patch }));
  const active = (value: string) => value !== "all" && "border-transparent bg-primary/10 font-semibold text-primary";
  // The rail picks one thing at a time (a goal, a use case or a trigger), as ManyChat's does.
  const pick = (patch: Partial<GalleryFilters>) => setFilters((current) => ({ ...current, goal: "all", trigger: "all", ...patch }));
  const unfiltered = filters.goal === "all" && filters.trigger === "all" && !filters.query.trim();
  const recommendedEntries = unfiltered
    ? visible.filter((entry) => entry.type === "template" && entry.template.meta?.recommended).slice(0, Math.max(0, 3 - featured.length))
    : [];
  const rest = visible.filter((entry) => !recommendedEntries.includes(entry));
  // A card's tag: its goal when it has one (more telling than the trigger most cards share), else what starts it.
  // When every card would show the same tag (a trigger filter, say), the tags say nothing and are left off.
  const tagOf = (entry: GalleryEntry) => {
    const goal = entry.goals.find((g) => tStarter.has(`goals.${g}`));
    return goal ? tStarter(`goals.${goal}`) : triggerLabel(entry.trigger);
  };
  const showTags = new Set(rest.map(tagOf)).size > 1;
  const railButton = (key: string, label: string, on: boolean, onClick: () => void) => (
    <button key={key} type="button" aria-pressed={on} onClick={onClick}
      className={cn("flex h-8 w-full items-center truncate rounded-lg px-2.5 text-left text-[13px] transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-primary",
        on ? "bg-muted font-semibold text-foreground" : "text-foreground/75 hover:bg-muted/60 hover:text-foreground")}>
      {label}
    </button>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 md:flex-row">
      <nav aria-label={tStarter("galleryTitle")} className="slim-scroll -ml-1 hidden min-h-0 shrink-0 space-y-3 overflow-y-auto pl-1 md:block md:w-48" data-testid="gallery-rail">
        {railButton("all", tStarter("allTemplates"), filters.goal === "all" && filters.trigger === "all", () => pick({}))}
        {goals.length > 0 && (
          <div>
            <p className="px-2.5 pb-1 text-xs font-medium text-foreground/65">{tStarter("byGoal")}</p>
            {goals.map((goal) => railButton(`goal:${goal}`, tStarter(`goals.${goal}`), filters.goal === `goal:${goal}`, () => pick({ goal: `goal:${goal}` })))}
          </div>
        )}
        {triggers.length > 1 && (
          <div>
            <p className="px-2.5 pb-1 text-xs font-medium text-foreground/65">{tStarter("byTrigger")}</p>
            {triggers.map((type) => railButton(`trigger:${type}`, triggerLabel(type), filters.trigger === type, () => pick({ trigger: type })))}
          </div>
        )}
        {categories.length > 0 && (
          <div>
            <p className="px-2.5 pb-1 text-xs font-medium text-foreground/65">{tNew("useCases")}</p>
            {categories.map((category) => railButton(`category:${category}`, t(`categories.${category}`), filters.goal === `category:${category}`, () => pick({ goal: `category:${category}` })))}
          </div>
        )}
      </nav>

    <div className="slim-scroll min-h-0 min-w-0 flex-1 space-y-3 overflow-y-auto px-1 pb-1">
      <div className="sticky top-0 z-10 -mx-1 flex flex-wrap items-center gap-2 bg-popover px-1 pb-1">
        {onBack && (
          <button type="button" onClick={onBack}
            className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-lg px-2 text-[13px] font-medium text-primary transition-colors hover:bg-primary/10 focus-visible:outline-2 focus-visible:outline-primary">
            <ChevronLeft className="h-3.5 w-3.5" aria-hidden />{tNew("back")}
          </button>
        )}
        <div className="relative min-w-0 flex-1 basis-56">
          <label htmlFor={searchId} className="sr-only">{t("searchLabel")}</label>
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input id={searchId} type="search" value={filters.query} autoFocus={!!initialQuery} onChange={(e) => set({ query: e.target.value })}
            placeholder={t("searchPlaceholder")} className="h-9 rounded-xl border-transparent bg-muted pl-9 shadow-none focus-visible:border-primary/40 focus-visible:bg-background focus-visible:ring-0" />
        </div>
        {goals.length + categories.length > 0 && (
          <OptionSelect size="sm" fit aria-label={tNew("goalFilter")} value={filters.goal} onValueChange={(goal) => set({ goal })}
            className={cn("w-auto rounded-lg px-2.5 text-[13px] font-medium data-[size=sm]:h-8 md:hidden", active(filters.goal))}
            options={[
              { value: "all", label: tNew("anyGoal") },
              ...goals.map((goal) => ({ value: `goal:${goal}`, label: tStarter(`goals.${goal}`), group: tNew("goals") })),
              ...categories.map((category) => ({ value: `category:${category}`, label: t(`categories.${category}`), group: tNew("useCases") })),
            ]} />
        )}
        {triggers.length > 1 && (
          <OptionSelect size="sm" fit aria-label={tNew("triggerFilter")} value={filters.trigger} onValueChange={(trigger) => set({ trigger })}
            className={cn("w-auto rounded-lg px-2.5 text-[13px] font-medium data-[size=sm]:h-8 md:hidden", active(filters.trigger))}
            options={[{ value: "all", label: tRow("anyTrigger") }, ...triggers.map((type) => ({ value: type, label: triggerLabel(type) }))]} />
        )}
      </div>

      {unfiltered && featured.length + recommendedEntries.length > 0 && (
        <section aria-label={tStarter("recommended")} className="space-y-2" data-testid="gallery-recommended">
          <h3 className="text-[13px] font-semibold text-foreground">{tStarter("recommended")}</h3>
          {/* Wide rows, two side by side; a single one spans the width instead of leaving a gap beside it. */}
          <div className={cn("grid grid-cols-1 gap-3", featured.length + recommendedEntries.length > 1 && "lg:grid-cols-2",
            (featured.length + recommendedEntries.length) % 2 === 1 && "lg:[&>*:last-child]:col-span-full")}>
            {featured.map((card) => (
              <GalleryCard key={`featured:${card.id}`} creating={creating} onUse={onUse} onDetails={setDetail} guided wide
                entry={{ type: "quick", key: `featured:${card.id}`, name: card.name, description: card.description, kind: "quick", trigger: card.trigger, goals: card.goals, category: null, card }} />
            ))}
            {recommendedEntries.map((entry) => (
              <GalleryCard key={entry.key} entry={entry} creating={creating} onUse={onUse} onDetails={setDetail} wide />
            ))}
          </div>
        </section>
      )}

      <h3 className="flex items-baseline gap-1.5 pt-1 text-[13px] font-semibold text-foreground">
        {unfiltered && featured.length + recommendedEntries.length > 0 ? tStarter("more") : tStarter("allTemplates")}
        <span className="text-xs font-normal tabular-nums text-muted-foreground">{rest.length}</span>
      </h3>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3" data-testid="automation-gallery">
        {leading}
        {rest.map((entry) => (
          <GalleryCard key={entry.key} entry={entry} creating={creating} onUse={onUse} onDetails={setDetail} tag={showTags ? tagOf(entry) : undefined} />
        ))}
      </div>
      {visible.length === 0 && <NoResults />}
    </div>
    </div>
  );
}

/** The start screen's Popular row: the guided setups first, then the recommended starters and the rest, `limit` cards. */
export function PopularTemplates({ templates, quick, featured = [], creating, onUse, onDetails, limit = 4 }: {
  templates: TemplateSummary[]; quick: QuickCard[]; featured?: QuickCard[]; creating: boolean;
  onUse: (slug: string) => void; onDetails: (template: TemplateSummary) => void; limit?: number;
}) {
  const entries = useMemo(() => galleryEntries(templates, quick), [templates, quick]);
  const picks: Array<{ entry: GalleryEntry; guided: boolean }> = [
    ...featured.map((card) => ({ guided: true, entry: { type: "quick" as const, key: `featured:${card.id}`, name: card.name, description: card.description, kind: "quick" as const, trigger: card.trigger, goals: card.goals, category: null, card } })),
    ...entries.map((entry) => ({ entry, guided: false })),
  ].slice(0, limit);
  return (
    <div className="grid grid-cols-1 gap-3 min-[420px]:grid-cols-2 lg:grid-cols-4" data-testid="gallery-popular">
      {picks.map(({ entry, guided }, i) => (
        <div key={entry.key} className="flex animate-in fade-in-0 slide-in-from-bottom-1 fill-mode-both duration-300 motion-reduce:animate-none" style={{ animationDelay: `${120 + i * 40}ms` }}>
          <div className="flex w-full"><GalleryCard entry={entry} guided={guided} compact creating={creating} onUse={onUse} onDetails={onDetails} /></div>
        </div>
      ))}
    </div>
  );
}

/**
 * One template card: its icon, name and one or two lines, and Use this. When the template has
 * details (story, phone preview), a click anywhere else on the card opens them.
 */
export function GalleryCard({ entry, creating, onUse, onDetails, guided = false, compact = false, wide = false, tag }: {
  entry: GalleryEntry; creating: boolean; onUse: (slug: string) => void; onDetails: (template: TemplateSummary) => void;
  /** A guided setup: a few questions, then it is ready (its button says so). */
  guided?: boolean;
  /** The start screen's Popular row: smaller, and one quiet button style (a guided setup gets a label). */
  compact?: boolean;
  /** The gallery's Recommended row: one row, icon on the left and the button on the right. */
  wide?: boolean;
  /** What starts it (the trigger), shown at the foot of the card. */
  tag?: string;
}) {
  const t = useTranslations("Flows.gallery");
  const tStarter = useTranslations("StarterFlows.instagram5");
  const Icon = entry.type === "quick" ? entry.card.icon : ICONS[entry.template.icon] ?? FileText;
  const template = entry.type === "template" ? entry.template : null;
  const hasDetails = !!template && !!(template.meta || template.preview?.length);
  // The AI mark sits inline after the last word, so a name that wraps keeps it beside the text.
  const label = (
    <>
      {entry.name}
      {template?.meta?.uses_ai && <AiSparkles className="ml-1 inline h-3.5 w-3.5 align-[-2px] text-primary" role="img" aria-label={tStarter("usesAi")} />}
    </>
  );
  const name = (
    <span className="flex min-w-0 items-center gap-1.5 text-sm font-semibold text-popover-foreground">
      {hasDetails ? (
        // The name opens the details; its stretched area covers the whole card.
        <button type="button" onClick={() => onDetails(template!)} aria-label={`${t("details")}: ${entry.name}`}
          className="line-clamp-2 text-left after:absolute after:inset-0 after:rounded-2xl after:content-[''] focus-visible:outline-none focus-visible:after:outline-2 focus-visible:after:outline-primary">
          {label}
        </button>
      ) : <span className="line-clamp-2">{label}</span>}
    </span>
  );
  // On the start screen every card has the same quiet button; a guided setup says so with a small label instead.
  const use = (
    <Button size="sm" variant={guided && !compact ? "default" : "outline"} disabled={creating} aria-label={`${t("useThis")}: ${entry.name}`}
      className="relative z-10 shrink-0"
      onClick={() => (entry.type === "quick" ? entry.card.onUse() : onUse(entry.template.slug))}>
      {guided ? tStarter("startGuided") : t("useThis")}
    </Button>
  );
  const frame = "group/gcard relative rounded-2xl border border-border bg-card text-left transition-[border-color,box-shadow,transform] duration-200 hover:-translate-y-0.5 hover:border-primary/60 hover:shadow-[0_10px_24px_-14px_rgb(15_23_42/0.35)] motion-reduce:hover:translate-y-0";
  const tile = (size: string) => (
    <span className={cn("inline-flex shrink-0 items-center justify-center rounded-[10px] bg-primary/10 text-primary", size)} aria-hidden>
      <Icon className="h-4 w-4" />
    </span>
  );

  if (wide) {
    // A soft tint marks the row as the place to start.
    return (
      // On a narrow window the button drops under the text (right-aligned) instead of squeezing the name.
      <div data-gallery-card={entry.key} data-kind={entry.kind} className={cn(frame, "flex flex-wrap items-center gap-3 bg-gradient-to-br from-primary/[0.06] to-card p-3.5 [&>button]:ml-auto")}>
        {tile("size-10")}
        <span className="flex min-w-0 flex-1 basis-36 flex-col gap-0.5">
          {name}
          <span className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">{entry.description}</span>
        </span>
        {use}
      </div>
    );
  }
  if (!compact) {
    // The gallery grid: icon beside the name, two lines, then what starts it and the button on one line.
    return (
      <div data-gallery-card={entry.key} data-kind={entry.kind} className={cn(frame, "flex flex-col gap-2 p-3.5")}>
        <div className="flex items-start gap-2.5">
          {tile("size-[34px]")}
          <span className="min-w-0 pt-2">{name}</span>
        </div>
        <span className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">{entry.description}</span>
        <div className="mt-auto flex items-center justify-between gap-2 pt-1">
          {tag ? <span className="truncate rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-foreground/75">{tag}</span> : <span />}
          {use}
        </div>
      </div>
    );
  }
  return (
    <div data-gallery-card={entry.key} data-kind={entry.kind} className={cn(frame, "flex flex-col gap-1.5 p-3")}>
      {tile("mb-0.5 size-8")}
      {name}
      <span className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">{entry.description}</span>
      <div className="mt-auto flex items-center justify-between gap-2 pt-1.5">
        {guided ? <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-800 dark:text-emerald-200">{tStarter("guidedTag")}</span> : <span />}
        {use}
      </div>
    </div>
  );
}
