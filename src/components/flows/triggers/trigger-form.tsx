"use client";

/**
 * The settings of one trigger, by type. Shared by the list view's trigger
 * panel (primary trigger) and the Stage 5 trigger stack (every trigger, in
 * the canvas side panel and under the list view's panel).
 */

import { useTranslations } from "next-intl";

import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { FlowChannelScope, FlowTriggerType } from "@/lib/flows/types";
import { AdClickTriggerFields, KeywordTriggerFields, OrderReceivedTriggerFields, TemplateReplyTriggerFields } from "../trigger-fields";
import {
  DefaultReplyTriggerFields,
  IgCommentTriggerFields,
  IgLiveCommentTriggerFields,
  IgRefTriggerFields,
  IgShareToStoryTriggerFields,
  IgSharedPostTriggerFields,
  IgStoryMentionTriggerFields,
  IgStoryReplyTriggerFields,
} from "./ig-trigger-fields";
import { ContactCreatedTriggerFields, OutsideHoursTriggerFields, TagAddedTriggerFields } from "./event-trigger-fields";
import { EventTriggerFilters } from "@/components/automations/event-trigger-filters";
import { isInstagramOrderTrigger } from "@/lib/channels/capabilities";
import { isEventTriggerType } from "@/lib/events/types";
import { RULES_INTO_FLOWS_TRIGGERS } from "@/lib/flows/types";
import { useRulesIntoFlows } from "@/hooks/use-rules-into-flows";
import {
  ButtonReplyTriggerFields,
  ContactDateTriggerFields,
  ConversationAssignedTriggerFields,
  EventRunNote,
  FieldChangedTriggerFields,
  MessageReceivedTriggerFields,
  ScheduleTriggerFields,
  TagRemovedTriggerFields,
} from "./rules-into-flows-fields";

type Config = Record<string, unknown>;

/** The title (Flows.builder) of each trigger type. */
export const TRIGGER_TITLE_KEYS: Record<FlowTriggerType, string> = {
  keyword: "triggerKeywordTitle",
  template_reply: "triggerTemplateReplyTitle",
  first_inbound_message: "triggerFirstInboundTitle",
  order_received: "triggerOrderReceivedTitle",
  ad_click: "triggerAdClickTitle",
  manual: "triggerManualTitle",
  default_reply: "triggerDefaultReplyTitle",
  ig_comment: "triggerIgCommentTitle",
  ig_story_reply: "triggerIgStoryReplyTitle",
  ig_story_mention: "triggerIgStoryMentionTitle",
  ig_live_comment: "triggerIgLiveCommentTitle",
  ig_ref: "triggerIgRefTitle",
  ig_share_to_story: "triggerIgShareToStoryTitle",
  ig_shared_post: "triggerIgSharedPostTitle",
  contact_created: "triggerContactCreatedTitle",
  tag_added: "triggerTagAddedTitle",
  outside_hours: "triggerOutsideHoursTitle",
  order_created: "triggerOrderCreatedTitle",
  order_paid: "triggerOrderPaidTitle",
  order_shipped: "triggerOrderShippedTitle",
  order_delivered: "triggerOrderDeliveredTitle",
  order_returned: "triggerOrderReturnedTitle",
  payment_received: "triggerPaymentReceivedTitle",
  payment_failed: "triggerPaymentFailedTitle",
  refund_completed: "triggerRefundCompletedTitle",
  form_submitted: "triggerFormSubmittedTitle",
  deal_stage_changed: "triggerDealStageChangedTitle",
  cart_abandoned: "triggerCartAbandonedTitle",
  appointment_booked: "triggerAppointmentBookedTitle",
  appointment_cancelled: "triggerAppointmentCancelledTitle",
  appointment_rescheduled: "triggerAppointmentRescheduledTitle",
  appointment_completed: "triggerAppointmentCompletedTitle",
  appointment_no_show: "triggerAppointmentNoShowTitle",
  tag_removed: "triggerTagRemovedTitle",
  field_changed: "triggerFieldChangedTitle",
  conversation_assigned: "triggerConversationAssignedTitle",
  contact_date: "triggerContactDateTitle",
  message_received: "triggerMessageReceivedTitle",
  button_reply: "triggerButtonReplyTitle",
  schedule: "triggerScheduleTitle",
};

/**
 * The title key of a trigger in a flow of `scope`: the ad trigger names the
 * ad it listens for (click-to-WhatsApp, or click-to-Instagram on Instagram),
 * and on the website chat the first message is "New website chat".
 */
export function triggerTitleKey(type: FlowTriggerType, scope?: FlowChannelScope | null): string {
  if (type === "first_inbound_message" && scope === "webchat") return "triggerNewWebchatTitle";
  return type === "ad_click" && scope === "instagram" ? "triggerAdClickInstagramTitle" : TRIGGER_TITLE_KEYS[type];
}

/** Whether `type` is one of the Rules-into-Flows triggers (P3 row 10a), offered only while the workspace's switch is on. */
export function isRulesIntoFlowsTrigger(type: FlowTriggerType): boolean {
  return (RULES_INTO_FLOWS_TRIGGERS as readonly string[]).includes(type);
}

/**
 * The settings of one trigger. A Rules-into-Flows trigger (row 10c) also says
 * that event flows send and end; while the workspace's switch is off (or still
 * loading) its settings are shown read-only, with a note once the switch is
 * known to be off (a draft made by "Copy to a flow" keeps showing its trigger).
 */
export function TriggerForm(props: Parameters<typeof TriggerFields>[0]) {
  const { enabled, loading } = useRulesIntoFlows();
  const t = useTranslations("Flows.triggers.rulesIntoFlows");
  const tBuilder = useTranslations("Flows.builder");
  if (props.instagramOnly && isInstagramOrderTrigger(props.type)) {
    return (
      <div className="space-y-2 md:col-span-2">
        <TriggerFields {...props} />
        <p className="text-xs text-muted-foreground" data-testid="instagram-order-hint">{tBuilder("triggerInstagramOrderHint")}</p>
      </div>
    );
  }
  if (!isRulesIntoFlowsTrigger(props.type)) return <TriggerFields {...props} />;
  return (
    <div className="space-y-2 md:col-span-2" data-testid="rules-into-flows-trigger">
      {!enabled && !loading && <p className="rounded-md bg-amber-500/10 px-2 py-1.5 text-xs text-amber-800 dark:text-amber-300" data-testid="rules-into-flows-off">{t("offNote")}</p>}
      <fieldset disabled={!enabled} inert={!enabled} className="m-0 min-w-0 border-0 p-0">
        <TriggerFields {...props} />
      </fieldset>
      <EventRunNote type={props.type} />
    </div>
  );
}

/** left-e: "New website chat" starts for every new chat, or only once the visitor sent the pre-chat form. */
function NewWebchatFields({ config, onChange }: { config: Config; onChange: (config: Config) => void }) {
  const t = useTranslations("Flows.webchat");
  const value = config.webchat_when === "prechat_submitted" ? "prechat_submitted" : "any";
  return (
    <div className="md:col-span-2">
      <label htmlFor="trigger-webchat-when" className="mb-1 block text-xs text-muted-foreground">{t("whenLabel")}</label>
      <Select value={value} onValueChange={(next) => onChange({ ...config, webchat_when: next === "prechat_submitted" ? next : undefined })}>
        <SelectTrigger id="trigger-webchat-when" className="bg-muted"><SelectValue>{t(`when.${value}`)}</SelectValue></SelectTrigger>
        <SelectContent>
          <SelectItem value="any">{t("when.any")}</SelectItem>
          <SelectItem value="prechat_submitted">{t("when.prechat_submitted")}</SelectItem>
        </SelectContent>
      </Select>
      <p className="mt-1 text-[10px] text-muted-foreground">{t("whenHelp")}</p>
    </div>
  );
}

function TriggerFields({ type, config, onChange, instagramOnly, webchat = false, messenger = false, shareToStoryOn }: {
  type: FlowTriggerType;
  config: Config;
  onChange: (config: Config) => void;
  /** The flow runs on Instagram only: the ad trigger describes click-to-Direct ads. */
  instagramOnly: boolean;
  /** left-e: a website chat flow: no matching by meaning, and "New website chat" has its own option. */
  webchat?: boolean;
  /** v2.3-g: a Messenger flow. */
  messenger?: boolean;
  shareToStoryOn: boolean;
}) {
  const t = useTranslations("Flows.builder");
  switch (type) {
    case "keyword":
      return <KeywordTriggerFields config={config} t={t} onChange={onChange} webchat={webchat} messenger={messenger} />;
    case "template_reply":
      return <TemplateReplyTriggerFields config={config} t={t} onChange={onChange} />;
    case "order_received":
      return <OrderReceivedTriggerFields t={t} />;
    case "ad_click":
      return <AdClickTriggerFields config={config} t={t} instagram={instagramOnly} onChange={onChange} />;
    case "default_reply":
      return <DefaultReplyTriggerFields config={config} onChange={onChange} instagram={instagramOnly} />;
    case "ig_comment":
      return <IgCommentTriggerFields config={config} onChange={onChange} />;
    case "ig_story_reply":
      return <IgStoryReplyTriggerFields config={config} onChange={onChange} />;
    case "ig_story_mention":
      return <IgStoryMentionTriggerFields config={config} onChange={onChange} />;
    case "ig_live_comment":
      return <IgLiveCommentTriggerFields config={config} onChange={onChange} />;
    case "ig_ref":
      return <IgRefTriggerFields config={config} onChange={onChange} />;
    case "ig_share_to_story":
      return <IgShareToStoryTriggerFields config={config} onChange={onChange} enabled={shareToStoryOn} />;
    case "ig_shared_post":
      return <IgSharedPostTriggerFields config={config} onChange={onChange} />;
    case "contact_created":
      return <ContactCreatedTriggerFields />;
    case "tag_added":
      return <TagAddedTriggerFields config={config} onChange={onChange} />;
    case "outside_hours":
      return <OutsideHoursTriggerFields config={config} onChange={onChange} />;
    case "tag_removed":
      return <TagRemovedTriggerFields config={config} onChange={onChange} />;
    case "field_changed":
      return <FieldChangedTriggerFields config={config} onChange={onChange} />;
    case "conversation_assigned":
      return <ConversationAssignedTriggerFields config={config} onChange={onChange} />;
    case "contact_date":
      return <ContactDateTriggerFields config={config} onChange={onChange} />;
    case "message_received":
      return <MessageReceivedTriggerFields />;
    case "button_reply":
      return <ButtonReplyTriggerFields config={config} onChange={onChange} />;
    case "schedule":
      return <ScheduleTriggerFields config={config} onChange={onChange} instagram={instagramOnly} />;
    case "first_inbound_message":
      return webchat ? <NewWebchatFields config={config} onChange={onChange} /> : null;
    case "manual":
      return null;
    case "payment_failed":
      return (
        <div className="space-y-2 md:col-span-2">
          <EventTriggerFilters trigger={type} config={config} onChange={onChange} />
          <p className="text-xs text-muted-foreground">{t("triggerPaymentFailedHint")}</p>
        </div>
      );
    default:
      // Batch 5: the event feed's triggers (orders, payments, forms, deals, carts, appointments).
      return isEventTriggerType(type) ? <div className="md:col-span-2"><EventTriggerFilters trigger={type} config={config} onChange={onChange} /></div> : null;
  }
}
