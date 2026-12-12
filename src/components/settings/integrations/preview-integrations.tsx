"use client";

// P4 UI preview (System B): Settings › Integrations, the "Coming soon" group. Nothing here connects,
// saves or calls an outside service; every Connect button only shows a "Preview: not connected yet"
// toast. System A must wire, each behind JWT + current membership + settings role + CSRF checks:
// Zapier/Pabbly/Make/n8n apps (API key auth on the existing v1 API), an incoming webhook trigger URL
// per workspace (signed, rate limited, writes inside withTenant), contact and tag outbound webhook
// events (add to src/lib/webhooks/events.ts), HubSpot/Zoho/Salesforce/LeadSquared OAuth sync,
// IndiaMART lead pull (API key stored encrypted, never returned to the browser), WhatsApp groups,
// Tally accounting export, WhatsApp calling settings, coexistence onboarding (embedded signup v5
// currently switches it off on purpose), and Gmail/Outlook as an inbox channel.

import { useState, type ComponentType } from "react";
import {
  Bot, Building2, Cloud, Inbox, KeyRound, Mail, Phone, PhoneCall, Smartphone, Users, Webhook, Workflow, Zap,
} from "lucide-react";
import { toast } from "sonner";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { PillChoice, PreviewCard, PreviewPill, ToggleRow } from "@/components/preview/preview-kit";
import { ChatWidgetPreviewCard, CodeSnippet, LeadFormsPreviewCard, PREVIEW_FIELD } from "./preview-website-cards";

type TileId =
  | "zapier" | "pabbly" | "make" | "n8n"
  | "hubspot" | "zoho" | "salesforce" | "leadsquared"
  | "gmail" | "outlook"
  | "waGroups" | "tally";

type GroupId = "automation" | "crm" | "email" | "more";

const GROUPS: Record<GroupId, { id: TileId; icon: ComponentType<{ className?: string }> }[]> = {
  automation: [{ id: "zapier", icon: Zap }, { id: "pabbly", icon: Workflow }, { id: "make", icon: Workflow }, { id: "n8n", icon: Bot }],
  crm: [{ id: "hubspot", icon: Building2 }, { id: "zoho", icon: Building2 }, { id: "salesforce", icon: Cloud }, { id: "leadsquared", icon: Building2 }],
  email: [{ id: "gmail", icon: Mail }, { id: "outlook", icon: Inbox }],
  more: [{ id: "waGroups", icon: Users }, { id: "tally", icon: Building2 }],
};

function useNotConnected() {
  const t = useTranslations("P4Preview.integrations");
  return () => toast(t("notConnected"));
}

function Tiles({ group }: { group: GroupId }) {
  const t = useTranslations("P4Preview.integrations");
  const notConnected = useNotConnected();
  return (
    <div className="space-y-3">
      <div>
        <h3 className="text-sm font-semibold text-foreground">{t(`groups.${group}.title`)}</h3>
        <p className="text-[13px] text-muted-foreground">{t(`groups.${group}.hint`)}</p>
      </div>
      <ul className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {GROUPS[group].map(({ id, icon: Icon }) => {
          const name = t(`tiles.${id}.name`);
          return (
            <li key={id} className="flex min-w-0 flex-col gap-3 rounded-xl border bg-card p-4">
              <div className="flex min-w-0 items-start gap-3">
                <span className="flex size-10 shrink-0 items-center justify-center rounded-[10px] bg-muted text-primary" aria-hidden>
                  <Icon className="size-5" />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="truncate text-sm font-semibold text-foreground">{name}</span>
                    <PreviewPill />
                  </div>
                  <p className="mt-0.5 text-xs text-muted-foreground">{t(`tiles.${id}.text`)}</p>
                </div>
              </div>
              <Button type="button" size="sm" variant="outline" className="mt-auto min-h-11 self-start rounded-full sm:min-h-8" onClick={notConnected}
                aria-label={t("connectApp", { name })}>
                {t("connect")}
              </Button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

// P4 UI preview: sample incoming webhook URL on a placeholder domain.
const SAMPLE_TRIGGER_URL = "https://hooks.example.com/in/wk_sample_7f3a9c21";
const CONTACT_TAG_EVENTS = ["contact.created", "contact.updated", "contact.deleted", "tag.added", "tag.removed"] as const;
type ContactTagEvent = (typeof CONTACT_TAG_EVENTS)[number];
const EVENT_KEY: Record<ContactTagEvent, string> = {
  "contact.created": "contactCreated",
  "contact.updated": "contactUpdated",
  "contact.deleted": "contactDeleted",
  "tag.added": "tagAdded",
  "tag.removed": "tagRemoved",
};

function WebhookTriggerCard() {
  const t = useTranslations("P4Preview.integrations");
  // P4 UI preview: sample chosen events.
  const [events, setEvents] = useState<ContactTagEvent[]>(["contact.created", "tag.added"]);
  return (
    <PreviewCard icon={Webhook} title={t("webhook.title")} hint={t("webhook.hint")}>
      <CodeSnippet code={SAMPLE_TRIGGER_URL} label={t("webhook.url")} />
      <p className="text-xs text-muted-foreground">{t("webhook.urlHelp")}</p>
      <fieldset className="space-y-2">
        <legend className="text-[13px] font-medium text-foreground">{t("webhook.events")}</legend>
        <p className="text-xs text-muted-foreground">{t("webhook.eventsHelp")}</p>
        <div className="grid gap-1 sm:grid-cols-2">
          {CONTACT_TAG_EVENTS.map((event) => (
            <label key={event} className="flex min-h-11 cursor-pointer items-start gap-2.5 rounded-xl px-2 py-2 hover:bg-muted/40 sm:min-h-0">
              <Checkbox className="mt-0.5" checked={events.includes(event)}
                onCheckedChange={(on) => setEvents((list) => (on === true ? [...list, event] : list.filter((e) => e !== event)))} />
              <span className="min-w-0">
                <span className="block font-mono text-xs text-foreground">{event}</span>
                <span className="block text-xs text-muted-foreground">{t(`webhook.event.${EVENT_KEY[event]}`)}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>
    </PreviewCard>
  );
}

// P4 UI preview: sample sync status (not a real sync).
const SAMPLE_INDIAMART_SYNC = { time: "12 Dec, 10:40 am", count: 14 };

function IndiaMartCard() {
  const t = useTranslations("P4Preview.integrations");
  const notConnected = useNotConnected();
  // Local state only: never stored, never sent.
  const [key, setKey] = useState("");
  return (
    <PreviewCard icon={KeyRound} title={t("indiamart.title")} hint={t("indiamart.hint")}
      action={<Button type="button" size="sm" variant="outline" className="min-h-11 rounded-full sm:min-h-8" disabled={key.trim().length < 8} onClick={notConnected}>{t("connect")}</Button>}>
      <div className="space-y-2">
        <label htmlFor="indiamart-key" className="text-[13px] font-medium text-foreground">{t("indiamart.key")}</label>
        <Input id="indiamart-key" type="password" autoComplete="off" spellCheck={false} value={key} maxLength={200}
          onChange={(e) => setKey(e.target.value)} className={PREVIEW_FIELD} />
        <p className="text-xs text-muted-foreground">{t("indiamart.keyHelp")}</p>
      </div>
      <div className="flex flex-wrap items-center gap-2 rounded-xl bg-muted/50 px-3 py-2.5 text-[13px]">
        <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-500/10 px-2 py-0.5 text-xs font-medium text-emerald-700 dark:text-emerald-300">
          <span className="size-1.5 rounded-full bg-emerald-500" aria-hidden />{t("indiamart.sample")}
        </span>
        <span className="text-muted-foreground">{t("indiamart.lastSynced", SAMPLE_INDIAMART_SYNC)}</span>
      </div>
    </PreviewCard>
  );
}

type CallReceivers = "everyone" | "assigned" | "team";

function CallingCard() {
  const t = useTranslations("P4Preview.integrations");
  const [on, setOn] = useState(false);
  const [from, setFrom] = useState("10:00");
  const [to, setTo] = useState("19:00");
  const [who, setWho] = useState<CallReceivers>("assigned");
  const [button, setButton] = useState(true);
  return (
    <PreviewCard icon={PhoneCall} title={t("calling.title")} hint={t("calling.hint")}>
      <ToggleRow title={t("calling.enable")} hint={t("calling.enableHint")} checked={on} onChange={setOn}>
        <div className="w-full space-y-4">
          <div className="space-y-2">
            <p className="text-[13px] font-medium text-foreground">{t("calling.hours")}</p>
            <div className="flex flex-wrap items-center gap-2">
              <Input type="time" aria-label={t("calling.from")} value={from} onChange={(e) => setFrom(e.target.value)} className={`${PREVIEW_FIELD} w-32`} />
              <span className="text-[13px] text-muted-foreground">{t("calling.to")}</span>
              <Input type="time" aria-label={t("calling.until")} value={to} onChange={(e) => setTo(e.target.value)} className={`${PREVIEW_FIELD} w-32`} />
            </div>
            <p className="text-xs text-muted-foreground">{t("calling.hoursHelp")}</p>
          </div>
          <div className="space-y-2">
            <p className="text-[13px] font-medium text-foreground">{t("calling.who")}</p>
            <PillChoice<CallReceivers> label={t("calling.who")} value={who} onChange={setWho}
              options={(["assigned", "team", "everyone"] as const).map((v) => ({ value: v, label: t(`calling.receivers.${v}`) }))} />
          </div>
          <ToggleRow title={t("calling.button")} hint={t("calling.buttonHint")} checked={button} onChange={setButton} />
        </div>
      </ToggleRow>
    </PreviewCard>
  );
}

function CoexistenceCard() {
  const t = useTranslations("P4Preview.integrations");
  const notConnected = useNotConnected();
  return (
    <PreviewCard icon={Smartphone} title={t("coexist.title")} hint={t("coexist.hint")}
      action={<Button type="button" size="sm" variant="outline" className="min-h-11 rounded-full sm:min-h-8" onClick={notConnected}>{t("coexist.connect")}</Button>}>
      <ul className="space-y-2 text-[13px] text-foreground">
        {(["one", "two", "three"] as const).map((k) => (
          <li key={k} className="flex gap-2">
            <Phone className="mt-0.5 size-3.5 shrink-0 text-primary" aria-hidden />
            <span>{t(`coexist.points.${k}`)}</span>
          </li>
        ))}
      </ul>
      <p className="rounded-xl bg-amber-500/10 px-3 py-2.5 text-xs text-amber-800 dark:text-amber-200">{t("coexist.note")}</p>
    </PreviewCard>
  );
}

/** The Integrations "Coming soon" group: preview-only tiles and cards. */
export function PreviewIntegrations() {
  const t = useTranslations("P4Preview.integrations");
    return (
    <section id="integration-coming-soon" className="scroll-mt-4 space-y-8" aria-labelledby="integrations-preview-title">
      <div>
        <div className="flex flex-wrap items-center gap-2">
          <h2 id="integrations-preview-title" className="text-lg font-semibold text-foreground">{t("title")}</h2>
          <PreviewPill />
        </div>
        <p className="mt-1 text-sm text-muted-foreground">{t("description")}</p>
      </div>
      <ChatWidgetPreviewCard />
      <LeadFormsPreviewCard />
      <Tiles group="automation" />
      <WebhookTriggerCard />
      <Tiles group="crm" />
      <IndiaMartCard />
      <Tiles group="email" />
      <Tiles group="more" />
      <CallingCard />
      <CoexistenceCard />
    </section>
  );
}
