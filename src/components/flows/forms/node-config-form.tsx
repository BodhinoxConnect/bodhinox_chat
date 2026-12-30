"use client";

/**
 * Per-node configuration form, dispatched by node_type.
 *
 * One component, ten branches. Each branch renders the inputs that
 * map onto the node's `config` JSONB shape (text + buttons for
 * send_buttons, prompt + var_key for collect_input, etc.) and forwards
 * edits up via `onUpdateConfig`.
 *
 * Why this lives in src/components/flows/forms/ instead of next to
 * the list editor: PR 2 (canvas editing) needs to mount the same
 * form in a side panel when a user clicks a node on the canvas.
 * Keeping the per-node forms here means there's exactly one place
 * where each form's behaviour and validation lives — drift between
 * "what the list editor shows" and "what the canvas side panel
 * shows" becomes impossible.
 *
 * `showAdvanced` is the disclosure that surfaces internal
 * identifiers (node_key, button reply_id, list row reply_id) — owned
 * by the host (NodeCard / SideSheet) so the toggle is rendered
 * outside this form alongside whatever delete/cancel buttons that
 * host wants. The form just reads the boolean and conditionally
 * renders the advanced rows.
 */

import { useCallback, useRef, useState } from "react";
import {
  List as ListIcon,
  Loader2,
  Paperclip,
  Plus,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import type { FlowChannelScope, SendMediaType } from "@/lib/flows/types";
import { SEND_FAILURE_NODE_TYPES, hasSendFailurePort } from "@/lib/flows/send-failure-port";
import { uploadAccountMedia, MEDIA_MAX_BYTES } from "@/lib/storage/upload-media";
import type { BuilderNode } from "../shared";
import { INTERACTIVE_LIMITS } from "@/lib/whatsapp/interactive-limits";
import { INSTAGRAM_LIMITS } from "@/lib/instagram/graph-limits";
import { MESSENGER_ACCEPT } from "@/lib/messenger/composer";
import { MESSENGER_LIMITS } from "@/lib/messenger/limits";
import { WEBCHAT_IMAGE_TYPES, WEBCHAT_PDF } from "@/lib/webchat/capabilities";
import { WEBCHAT_MAX_TEXT } from "@/lib/webchat/config";
import { NextNodeRow, TextRow } from "./fields";
import { AddRowButton, BubbleInput, MessageBubble, ReplyRow, SendWindowLine, WINDOW_STEPS } from "./message-bubble";
import { WordingsFieldWithStats } from "./wordings-field";
import { ConditionForm, QuestionForm, SetAttributeForm, TimingFields } from "./question-forms";
import { useUserTags } from "./use-pickers";
import { ApiRequestForm, AssignAgentForm, ConnectFlowForm, SendTemplateForm } from "./integration-forms";
import { SendFormStepForm } from "./send-form-step";
import { LocationStepForm } from "./location-step-form";
import { SmsStepForm } from "./sms-step-form";
import { PaymentLinkForm } from "./payment-forms";
import { BookAppointmentForm } from "./appointment-forms";
import { AiReplyForm } from "./ai-reply-form";
import { ConversionEventForm } from "./conversion-event-form";
import { StorefrontLinkForm } from "./storefront-link-form";
import { CommerceStepForm } from "./commerce-forms";
import { commentTriggerOf, useFlowEditor, useOptionalFlowEditor } from "../flow-editor-state";
import { commentStepIssue } from "../nodes/ig-node-config";
import { IgCommentReplyForm } from "../nodes/ig-comment-reply-form";
import { IgPrivateReplyForm } from "../nodes/ig-private-reply-form";
import { IgCardForm } from "../nodes/ig-card-form";
import { IgLinkButtons } from "../nodes/ig-link-buttons";
import { startsFromComment } from "@/lib/flows/types";
import { ActionsForm } from "./actions-form";
import { RandomizerForm } from "./randomizer-form";
import { SmartDelayForm } from "./smart-delay-form";
import { GoogleSheetsForm } from "./google-sheets-form";

interface NodeConfigFormProps {
  node: BuilderNode;
  allNodes: BuilderNode[];
  showAdvanced: boolean;
  /** The Simple builder folds Timing into its "More options"; elsewhere it shows. */
  showTiming?: boolean;
  onUpdateConfig: (patch: Record<string, unknown>) => void;
}

export function NodeConfigForm(props: NodeConfigFormProps) {
  const t = useTranslations("Flows.builder.form");
  return (
    <>
      <NodeFields {...props} />
      {/* A private reply takes no typing delay (its form has its own reply timeout); a smart delay is the wait itself. */}
      {props.showTiming !== false && props.node.node_type !== "ig_private_reply" && props.node.node_type !== "smart_delay" && props.node.node_type !== "end" && (
        <TimingFields node={props.node} allNodes={props.allNodes} onUpdateConfig={props.onUpdateConfig} t={t} />
      )}
      <SendFailureFields {...props} />
    </>
  );
}

/**
 * v1.3-f: a message step's Failed path. Offered while the deployment has it switched on; a step that
 * already has one always shows it, so it can be taken off again.
 */
export function SendFailureFields({ node, allNodes, showTiming, onUpdateConfig }: Pick<NodeConfigFormProps, "node" | "allNodes" | "showTiming" | "onUpdateConfig">) {
  const t = useTranslations("Flows.builder");
  const tMessenger = useTranslations("Flows.messenger");
  const editor = useOptionalFlowEditor();
  const messenger = editor?.channelScope === "messenger";
  const offered = (editor?.sendFailurePath ?? false) && showTiming !== false && SEND_FAILURE_NODE_TYPES.has(node.node_type);
  const on = hasSendFailurePort(node);
  if (!offered && !on) return null;
  const id = `failure-path-${node.node_key}`;
  return (
    <div className="space-y-2 rounded-xl bg-muted/50 px-3 py-2.5">
      <div className="flex items-center justify-between gap-3">
        <label htmlFor={id} className="text-xs font-medium text-foreground">{t("form.failurePath")}</label>
        <Switch id={id} checked={on} onCheckedChange={(checked) => onUpdateConfig({ failure_next: checked ? "" : undefined })} />
      </div>
      <p className="text-xs text-muted-foreground">{messenger ? tMessenger("failurePathHint") : t("form.failurePathHint")}</p>
      {on && (
        <NextNodeRow
          value={node.config.failure_next as string}
          allNodes={allNodes}
          currentKey={node.node_key}
          onChange={(v) => onUpdateConfig({ failure_next: v })}
          label={t("ports.failed")}
        />
      )}
    </div>
  );
}

/** How long a text message may be: WhatsApp 4,096 characters, Instagram 1,000 bytes, website chat 4,000 and Messenger 1,999 characters. */
const textLimit = (scope: FlowChannelScope) => ({
  maxLength: scope === "instagram" ? INSTAGRAM_LIMITS.textBytes : scope === "webchat" ? WEBCHAT_MAX_TEXT : scope === "messenger" ? MESSENGER_LIMITS.textChars : 4096,
  bytes: scope === "instagram",
});

/** WhatsApp message steps open with "Send within 24 hour window", ManyChat-style. */
function NodeFields(props: NodeConfigFormProps) {
  const { channelScope, state, nodeTypes, updateNode } = useFlowEditor();
  const commentTrigger = channelScope === "instagram" && startsFromComment(commentTriggerOf(state));
  const windowLine = WINDOW_STEPS.has(props.node.node_type) && nodeTypes.includes("send_template") && !commentTrigger;
  return (
    <>
      {windowLine && <SendWindowLine node={props.node} onSwitch={(patch) => updateNode(props.node.node_key, patch)} />}
      <StepFields {...props} />
    </>
  );
}

function StepFields({
  node,
  allNodes,
  showAdvanced,
  onUpdateConfig,
}: NodeConfigFormProps) {
  const t = useTranslations("Flows.builder.form");
  const tc = useTranslations("Flows.builder.composer");
  const tNodes = useTranslations("Flows.nodes");
  const { channelScope, state } = useFlowEditor();
  const cfg = node.config;
  // Stage 5: a flow that starts from a comment picks "private reply" as a send mode of the message step.
  const commentTrigger = channelScope === "instagram" && startsFromComment(commentTriggerOf(state));
  // Why a comment step cannot run where it is placed (not a comment flow, or not first).
  const commentIssue = commentStepIssue(node, commentTriggerOf(state), state.entry_node_id, state.nodes);
  const commentNotice = commentIssue === "onlyCommentFlows" ? tNodes("igCommentReply.onlyCommentFlows")
    : commentIssue === "firstOnly" ? tNodes("igPrivateReply.firstOnly") : null;
  switch (node.node_type) {
    case "start":
      return (
        <NextNodeRow
          value={(cfg as { next_node_key?: string }).next_node_key ?? ""}
          allNodes={allNodes}
          currentKey={node.node_key}
          onChange={(v) => onUpdateConfig({ next_node_key: v })}
          label={t("advancesTo")}
        />
      );

    case "send_message":
      return (
        <>
          {commentTrigger && <SendModeSwitch node={node} />}
          <MessageBubble>
            <TextRow
              bare
              label={t("textToCustomer")}
              placeholder={tc("textPlaceholder")}
              value={(cfg as { text?: string }).text ?? ""}
              onChange={(v) => onUpdateConfig({ text: v })}
              rows={3}
              variables={{ nodes: allNodes, currentKey: node.node_key }}
              {...textLimit(channelScope)}
            />
          </MessageBubble>
          <WordingsFieldWithStats nodeKey={node.node_key} value={(cfg as { alt_texts?: string[] }).alt_texts} onChange={(v) => onUpdateConfig({ alt_texts: v })}
            {...textLimit(channelScope)}
            variables={{ nodes: allNodes, currentKey: node.node_key }} />
          <NextNodeRow
            value={(cfg as { next_node_key?: string }).next_node_key ?? ""}
            allNodes={allNodes}
            currentKey={node.node_key}
            onChange={(v) => onUpdateConfig({ next_node_key: v })}
            label={t("advancesTo")}
          />
        </>
      );

    case "send_buttons":
      return (
        <SendButtonsForm
          cfg={cfg as SendButtonsCfg}
          allNodes={allNodes}
          currentKey={node.node_key}
          onUpdateConfig={onUpdateConfig}
          showAdvanced={showAdvanced}
          instagram={channelScope === "instagram"}
          messenger={channelScope === "messenger"}
          t={t}
        />
      );

    case "send_list":
      return (
        <SendListForm
          cfg={cfg as SendListCfg}
          allNodes={allNodes}
          currentKey={node.node_key}
          onUpdateConfig={onUpdateConfig}
          showAdvanced={showAdvanced}
          messenger={channelScope === "messenger"}
          t={t}
        />
      );

    case "send_media":
      return (
        <SendMediaForm
          cfg={cfg as SendMediaCfg}
          allNodes={allNodes}
          currentKey={node.node_key}
          onUpdateConfig={onUpdateConfig}
          webchat={channelScope === "webchat"}
          messenger={channelScope === "messenger"}
          t={t}
        />
      );

    case "send_sms":
      return <SmsStepForm node={node} allNodes={allNodes} onUpdateConfig={onUpdateConfig} t={t} />;

    case "send_location":
      return <LocationStepForm node={node} allNodes={allNodes} onUpdateConfig={onUpdateConfig} t={t} />;

    case "collect_input":
    case "ask_media":
    case "ask_location":
    case "ask_address":
      return <QuestionForm node={node} allNodes={allNodes} onUpdateConfig={onUpdateConfig} t={t} instagram={channelScope === "instagram"}
        messenger={channelScope === "messenger"} />;

    case "send_product":
    case "send_product_list":
    case "send_catalog":
      return <CommerceStepForm node={node} allNodes={allNodes} onUpdateConfig={onUpdateConfig} t={t} />;

    case "send_form":
      return <SendFormStepForm node={node} allNodes={allNodes} onUpdateConfig={onUpdateConfig} t={t} />;

    case "payment_link":
      return <PaymentLinkForm key={node.node_key} node={node} allNodes={allNodes} onUpdateConfig={onUpdateConfig} t={t} />;

    case "book_appointment":
      return <BookAppointmentForm node={node} allNodes={allNodes} onUpdateConfig={onUpdateConfig} t={t} />;

    case "ai_reply":
      return <AiReplyForm node={node} allNodes={allNodes} onUpdateConfig={onUpdateConfig} t={t} instagram={channelScope === "instagram"} webchat={channelScope === "webchat"} />;

    case "conversion_event":
      return <ConversionEventForm node={node} allNodes={allNodes} onUpdateConfig={onUpdateConfig} t={t} />;

    case "send_storefront_link":
      return <StorefrontLinkForm node={node} allNodes={allNodes} onUpdateConfig={onUpdateConfig} t={t} />;

    case "set_attribute":
      return <SetAttributeForm node={node} allNodes={allNodes} onUpdateConfig={onUpdateConfig} t={t} />;

    case "send_template":
      return <SendTemplateForm node={node} allNodes={allNodes} onUpdateConfig={onUpdateConfig} t={t} />;

    case "api_request":
      return <ApiRequestForm node={node} allNodes={allNodes} onUpdateConfig={onUpdateConfig} t={t} />;

    case "assign_agent":
      return <AssignAgentForm node={node} allNodes={allNodes} onUpdateConfig={onUpdateConfig} t={t} />;

    case "connect_flow":
      return <ConnectFlowForm node={node} allNodes={allNodes} onUpdateConfig={onUpdateConfig} t={t} />;

    case "condition":
      return <ConditionForm node={node} allNodes={allNodes} onUpdateConfig={onUpdateConfig} t={t} scope={channelScope} />;

    case "set_tag":
      return (
        <SetTagForm
          cfg={cfg as SetTagCfg}
          allNodes={allNodes}
          currentKey={node.node_key}
          onUpdateConfig={onUpdateConfig}
          t={t}
        />
      );

    case "ig_comment_reply":
      return <IgCommentReplyForm node={node} allNodes={allNodes} onUpdateConfig={onUpdateConfig} notice={commentNotice} t={t} />;

    case "ig_private_reply":
      return (
        <>
          {commentTrigger && <SendModeSwitch node={node} />}
          <IgPrivateReplyForm node={node} allNodes={allNodes} onUpdateConfig={onUpdateConfig} notice={commentNotice} t={t} />
        </>
      );

    case "actions":
      return <ActionsForm node={node} allNodes={allNodes} onUpdateConfig={onUpdateConfig} />;

    case "randomizer":
      return <RandomizerForm node={node} allNodes={allNodes} onUpdateConfig={onUpdateConfig} />;

    case "smart_delay":
      return <SmartDelayForm node={node} allNodes={allNodes} onUpdateConfig={onUpdateConfig} instagram={channelScope === "instagram"}
        messenger={channelScope === "messenger"} whatsapp={channelScope === "whatsapp" || channelScope === "webchat"} />;

    case "google_sheets":
      return <GoogleSheetsForm node={node} allNodes={allNodes} onUpdateConfig={onUpdateConfig} />;

    case "send_card":
    case "send_gallery":
      return <IgCardForm node={node} allNodes={allNodes} onUpdateConfig={onUpdateConfig} t={t} />;

    case "handoff":
      return (
        <TextRow
          label={t("internalNote")}
          value={(cfg as { note?: string }).note ?? ""}
          onChange={(v) => onUpdateConfig({ note: v })}
          rows={2}
        />
      );

    case "end":
      return (
        <p className="text-xs text-muted-foreground">
          {t("endNodeHelp")}
        </p>
      );
  }
}

// ============================================================
// Send mode (Stage 5): "Within the messaging window" or "As a private reply"
// ============================================================

/**
 * The message step of a comment-started flow picks how it is sent instead of
 * the author picking a separate step type: a private reply is the
 * `ig_private_reply` step, a message in the window is `send_message`. The
 * text and next step carry over. Only one private reply per flow.
 */
export function switchSendMode(node: BuilderNode, mode: "window" | "private_reply", optInLabel: string): Partial<BuilderNode> | null {
  const text = typeof node.config.text === "string" ? node.config.text : "";
  const next = typeof node.config.next_node_key === "string" ? node.config.next_node_key : "";
  // Both step types carry extra wordings; keep them, and add no key when there are none.
  const alts = Array.isArray(node.config.alt_texts) ? { alt_texts: node.config.alt_texts } : {};
  if (mode === "private_reply" && node.node_type === "send_message") {
    return { node_type: "ig_private_reply", config: { text, opt_in_label: optInLabel, next_node_key: next, ...alts } };
  }
  if (mode === "window" && node.node_type === "ig_private_reply") {
    return { node_type: "send_message", config: { text, next_node_key: next, ...alts } };
  }
  return null;
}

function SendModeSwitch({ node }: { node: BuilderNode }) {
  const tc = useTranslations("Flows.canvas");
  const tState = useTranslations("Flows.editorState");
  const { state, updateNode } = useFlowEditor();
  const mode = node.node_type === "ig_private_reply" ? "private_reply" : "window";
  const otherReply = state.nodes.some((n) => n.node_type === "ig_private_reply" && n.node_key !== node.node_key);
  return (
    <div>
      <label htmlFor={`send-mode-${node.node_key}`} className="mb-1 block text-xs text-muted-foreground">{tc("sendMode")}</label>
      <Select value={mode} onValueChange={(value) => {
        const patch = switchSendMode(node, value as "window" | "private_reply", tState("defaultOptInLabel"));
        if (patch) updateNode(node.node_key, patch);
      }}>
        <SelectTrigger id={`send-mode-${node.node_key}`} className="bg-muted"><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value="window">{tc("sendInWindow")}</SelectItem>
          <SelectItem value="private_reply" disabled={otherReply && mode !== "private_reply"}>{tc("sendPrivateReply")}</SelectItem>
        </SelectContent>
      </Select>
    </div>
  );
}

// ============================================================
// send_buttons
// ============================================================

interface SendButtonsCfg {
  header_text?: string;
  text?: string;
  footer_text?: string;
  buttons?: Array<{ reply_id: string; title: string; next_node_key: string }>;
  /** Instagram and Messenger flows: buttons that open a link (they share the 3-button limit). */
  link_buttons?: unknown;
}

function SendButtonsForm({
  cfg,
  allNodes,
  currentKey,
  onUpdateConfig,
  showAdvanced,
  instagram,
  messenger,
  t,
}: {
  cfg: SendButtonsCfg;
  allNodes: BuilderNode[];
  currentKey: string;
  onUpdateConfig: (patch: Record<string, unknown>) => void;
  showAdvanced: boolean;
  /** An Instagram flow: link buttons are offered and share the 3-button limit. */
  instagram: boolean;
  /** A Messenger flow: link buttons too; the text shares 640 characters with its header and footer. */
  messenger: boolean;
  t: ReturnType<typeof useTranslations>;
}) {
  const tc = useTranslations("Flows.builder.composer");
  const tMessenger = useTranslations("Flows.messenger");
  const buttons = cfg.buttons ?? [];
  const links = instagram || messenger;
  // They go out as one text, joined by an empty line (lib/flows/messenger-validation.ts).
  const around = [cfg.header_text, cfg.footer_text].reduce((sum, part) => sum + (part?.trim() ? part.trim().length + 2 : 0), 0);
  const linkCount = links && Array.isArray(cfg.link_buttons) ? cfg.link_buttons.length : 0;
  const updateButton = (
    idx: number,
    patch: Partial<NonNullable<SendButtonsCfg["buttons"]>[number]>,
  ) => {
    onUpdateConfig({
      buttons: buttons.map((b, i) => (i === idx ? { ...b, ...patch } : b)),
    });
  };
  const addButton = () =>
    onUpdateConfig({
      buttons: [
        ...buttons,
        {
          reply_id: `btn_${buttons.length + 1}`,
          title: t("defaultOptionTitle"),
          next_node_key: "",
        },
      ],
    });
  const removeButton = (idx: number) =>
    onUpdateConfig({ buttons: buttons.filter((_, i) => i !== idx) });

  return (
    <>
      <MessageBubble>
        <TextRow
          bare
          label={t("bodyText")}
          placeholder={tc("textPlaceholder")}
          value={cfg.text ?? ""}
          onChange={(v) => onUpdateConfig({ text: v })}
          rows={3}
          variables={{ nodes: allNodes, currentKey }}
          // WhatsApp's interactive body: 1,024 characters. Instagram: 1,000 bytes, or with link
          // buttons a button template, whose text and footer share 640 characters.
          maxLength={messenger ? Math.max(0, MESSENGER_LIMITS.buttonTextChars - around) : !instagram ? INTERACTIVE_LIMITS.bodyMaxLength
            : linkCount ? Math.max(0, INSTAGRAM_LIMITS.buttonTemplateTextChars - (cfg.footer_text ?? "").length) : INSTAGRAM_LIMITS.textBytes}
          bytes={instagram && !linkCount}
        />
        <BubbleInput label={t("footerText")} placeholder={tc("footnotePlaceholder")} value={cfg.footer_text ?? ""} maxLength={60}
          onChange={(v) => onUpdateConfig({ footer_text: v })} className="text-muted-foreground" />
        {buttons.map((b, i) => (
          <ReplyRow
            key={i}
            title={b.title}
            onTitle={(title) => updateButton(i, { title })}
            titleLabel={tc("buttonTitle")}
            maxLength={20}
            next={b.next_node_key}
            onNext={(next_node_key) => updateButton(i, { next_node_key })}
            onRemove={() => removeButton(i)}
            removeLabel={t("removeButton")}
            replyId={b.reply_id}
            onReplyId={(reply_id) => updateButton(i, { reply_id: reply_id || `btn_${i + 1}` })}
            showAdvanced={showAdvanced}
            allNodes={allNodes}
            currentKey={currentKey}
          />
        ))}
        {buttons.length + linkCount < 3 && <AddRowButton label={t("addButton")} onClick={addButton} />}
      </MessageBubble>
      <p className="text-muted-foreground px-1 text-[11px]">{tc("buttonsHint")}</p>
      {links && (
        <IgLinkButtons value={cfg.link_buttons} replyButtons={buttons.length} removeLabel={t("removeButton")}
          help={messenger ? tMessenger("linkButtonsHelp") : undefined}
          onChange={(link_buttons) => onUpdateConfig({ link_buttons })}
          // The form opens as this contact's own (a personal link) only through a tracked link.
          onPickForm={() => onUpdateConfig({ track_clicks: true })} />
      )}
    </>
  );
}

// ============================================================
// send_list
// ============================================================

interface SendListCfg {
  text?: string;
  button_label?: string;
  footer_text?: string;
  sections?: Array<{
    title?: string;
    rows: Array<{
      reply_id: string;
      title: string;
      description?: string;
      next_node_key: string;
    }>;
  }>;
}

function SendListForm({
  cfg,
  allNodes,
  currentKey,
  onUpdateConfig,
  showAdvanced,
  messenger,
  t,
}: {
  cfg: SendListCfg;
  allNodes: BuilderNode[];
  currentKey: string;
  onUpdateConfig: (patch: Record<string, unknown>) => void;
  showAdvanced: boolean;
  /** A Messenger flow: the options go out as quick replies, so there is no list button, title or description to see. */
  messenger: boolean;
  t: ReturnType<typeof useTranslations>;
}) {
  const tc = useTranslations("Flows.builder.composer");
  const tMessenger = useTranslations("Flows.messenger");
  const maxRows = messenger ? MESSENGER_LIMITS.quickReplies : 10;
  const sections = cfg.sections ?? [];
  const totalRows = sections.reduce((sum, s) => sum + s.rows.length, 0);

  const updateSection = (
    sIdx: number,
    patch: Partial<NonNullable<SendListCfg["sections"]>[number]>,
  ) => {
    onUpdateConfig({
      sections: sections.map((s, i) =>
        i === sIdx ? { ...s, ...patch } : s,
      ),
    });
  };
  const addSection = () =>
    onUpdateConfig({
      sections: [
        ...sections,
        {
          title: "",
          rows: [
            {
              reply_id: `row_${totalRows + 1}`,
              title: t("optionN", { n: totalRows + 1 }),
              next_node_key: "",
            },
          ],
        },
      ],
    });
  const removeSection = (sIdx: number) =>
    onUpdateConfig({ sections: sections.filter((_, i) => i !== sIdx) });
  const updateRow = (
    sIdx: number,
    rIdx: number,
    patch: Partial<
      NonNullable<SendListCfg["sections"]>[number]["rows"][number]
    >,
  ) => {
    onUpdateConfig({
      sections: sections.map((s, i) =>
        i === sIdx
          ? {
              ...s,
              rows: s.rows.map((r, j) => (j === rIdx ? { ...r, ...patch } : r)),
            }
          : s,
      ),
    });
  };
  const addRow = (sIdx: number) =>
    onUpdateConfig({
      sections: sections.map((s, i) =>
        i === sIdx
          ? {
              ...s,
              rows: [
                ...s.rows,
                {
                  reply_id: `row_${totalRows + 1}`,
                  title: t("optionN", { n: totalRows + 1 }),
                  next_node_key: "",
                },
              ],
            }
          : s,
      ),
    });
  const removeRow = (sIdx: number, rIdx: number) =>
    onUpdateConfig({
      sections: sections.map((s, i) =>
        i === sIdx ? { ...s, rows: s.rows.filter((_, j) => j !== rIdx) } : s,
      ),
    });

  return (
    <>
      <MessageBubble>
        <TextRow
          bare
          label={t("bodyText")}
          placeholder={tc("textPlaceholder")}
          value={cfg.text ?? ""}
          onChange={(v) => onUpdateConfig({ text: v })}
          rows={3}
          variables={{ nodes: allNodes, currentKey }}
          // An interactive list's body: the sender refuses more than 1,024 characters.
          maxLength={INTERACTIVE_LIMITS.bodyMaxLength}
        />
        <BubbleInput label={t("footerText")} placeholder={tc("footnotePlaceholder")} value={cfg.footer_text ?? ""} maxLength={60}
          onChange={(v) => onUpdateConfig({ footer_text: v })} className="text-muted-foreground" />
        {!(messenger && cfg.button_label?.trim()) && <BubbleInput label={t("buttonLabel")} placeholder={tc("listButtonPlaceholder")} value={cfg.button_label ?? ""} maxLength={20}
          onChange={(v) => onUpdateConfig({ button_label: v })} className="bg-card [&_input]:text-center [&_input]:font-medium [&_input]:text-primary"
          icon={<ListIcon className="text-primary h-4 w-4 shrink-0" aria-hidden />} />}
      </MessageBubble>

      <div className="flex flex-col gap-3">
        <p className="text-muted-foreground text-xs">{messenger ? tMessenger("listHint", { max: maxRows }) : tc("listOptionsHint")}</p>
        {sections.map((section, sIdx) => (
          <MessageBubble key={sIdx} className="bg-card">
            {!(messenger && sections.length === 1 && !section.title) && <div className="flex items-center gap-1 px-2">
              <input
                value={section.title ?? ""}
                onChange={(e) => updateSection(sIdx, { title: e.target.value })}
                placeholder={t("sectionTitlePlaceholder", { count: sIdx + 1 })}
                aria-label={t("sectionTitlePlaceholder", { count: sIdx + 1 })}
                maxLength={24}
                className="min-w-0 flex-1 bg-transparent px-1.5 py-2 text-[11px] font-semibold outline-none placeholder:font-normal placeholder:text-muted-foreground"
              />
              {sections.length > 1 && (
                <Button variant="ghost" size="icon-sm" onClick={() => removeSection(sIdx)} aria-label={t("removeSection")}
                  className="text-muted-foreground shrink-0 hover:bg-red-500/10 hover:text-red-500">
                  <Trash2 className="h-3.5 w-3.5" />
                </Button>
              )}
            </div>}
            {section.rows.map((row, rIdx) => (
              <ReplyRow
                key={rIdx}
                title={row.title}
                onTitle={(title) => updateRow(sIdx, rIdx, { title })}
                titleLabel={tc("optionTitle")}
                maxLength={messenger ? MESSENGER_LIMITS.quickReplyTitleChars : 24}
                next={row.next_node_key}
                onNext={(next_node_key) => updateRow(sIdx, rIdx, { next_node_key })}
                onRemove={() => removeRow(sIdx, rIdx)}
                removeLabel={t("removeRow")}
                replyId={row.reply_id}
                onReplyId={(reply_id) => updateRow(sIdx, rIdx, { reply_id: reply_id || `row_${rIdx + 1}` })}
                showAdvanced={showAdvanced}
                allNodes={allNodes}
                currentKey={currentKey}
                extra={messenger && !row.description ? undefined : (
                  <label className="block text-xs text-muted-foreground">
                    {tc("optionDescription")}
                    <Input value={row.description ?? ""} maxLength={72} onChange={(e) => updateRow(sIdx, rIdx, { description: e.target.value })}
                      className="bg-muted mt-1 text-sm" />
                  </label>
                )}
              />
            ))}
            {totalRows < maxRows && <AddRowButton label={t("addRow")} onClick={() => addRow(sIdx)} />}
          </MessageBubble>
        ))}
        {/* WhatsApp's interactive-list spec caps sections at 10 and rows at 10 in all. */}
        {!messenger && sections.length < 10 && totalRows < 10 && (
          <Button variant="ghost" size="sm" onClick={addSection} className="self-start">
            <Plus className="h-3.5 w-3.5" />
            {t("addSection")}
          </Button>
        )}
      </div>
    </>
  );
}

// ============================================================
// set_tag
// ============================================================

interface SetTagCfg {
  mode?: "add" | "remove";
  tag_id?: string;
  next_node_key?: string;
}

function SetTagForm({
  cfg,
  allNodes,
  currentKey,
  onUpdateConfig,
  t,
}: {
  cfg: SetTagCfg;
  allNodes: BuilderNode[];
  currentKey: string;
  onUpdateConfig: (patch: Record<string, unknown>) => void;
  t: ReturnType<typeof useTranslations>;
}) {
  const tags = useUserTags();

  return (
    <>
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        <div>
          <label className="mb-1 block text-xs text-muted-foreground">{t("actionLabel")}</label>
          <Select
            value={cfg.mode ?? "add"}
            onValueChange={(v) =>
              onUpdateConfig({ mode: v as SetTagCfg["mode"] })
            }
          >
            <SelectTrigger className="bg-muted">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="add">{t("addTag")}</SelectItem>
              <SelectItem value="remove">{t("removeTag")}</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div>
          <label className="mb-1 block text-xs text-muted-foreground">{t("tagLabel")}</label>
          {tags.length > 0 ? (
            <Select
              value={cfg.tag_id ?? ""}
              onValueChange={(v) => onUpdateConfig({ tag_id: v })}
            >
              <SelectTrigger className="bg-muted">
                <SelectValue placeholder={t("pickTag")} />
              </SelectTrigger>
              <SelectContent>
                {tags.map((t) => (
                  <SelectItem key={t.id} value={t.id}>
                    {t.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : (
            <Input
              value={cfg.tag_id ?? ""}
              onChange={(e) => onUpdateConfig({ tag_id: e.target.value })}
              placeholder={t("tagUuidPlaceholder")}
              className="bg-muted font-mono text-xs"
            />
          )}
        </div>
      </div>
      <NextNodeRow
        value={cfg.next_node_key ?? ""}
        allNodes={allNodes}
        currentKey={currentKey}
        onChange={(v) => onUpdateConfig({ next_node_key: v })}
        label={t("thenAdvanceTo")}
      />
    </>
  );
}

// ============================================================
// send_media
// ============================================================

interface SendMediaCfg {
  media_type?: SendMediaType;
  media_url?: string;
  caption?: string;
  filename?: string;
  next_node_key?: string;
}

// Mirrors the bucket's allowed_mime_types from migration 016. Kept in
// sync with the storage policy so the picker rejects unsupported files
// before they hit the network rather than failing with a confusing
// storage policy / mime-type error.
export const MEDIA_ACCEPT: Record<NonNullable<SendMediaCfg["media_type"]>, string> = {
  image: "image/png,image/jpeg,image/webp",
  video: "video/mp4,video/3gpp",
  document:
    "application/pdf,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-powerpoint,application/vnd.openxmlformats-officedocument.presentationml.presentation,text/plain",
  // Stage 3: audio WhatsApp sends (AAC, M4A, MP3, Ogg/Opus). Instagram plays only
  // AAC/M4A among these; an Instagram flow flags the rest (nodeAvailableOn).
  audio: "audio/aac,audio/mp4,audio/mpeg,audio/ogg",
};

export const FLOW_MEDIA_BUCKET = "flow-media";

/** left-e: what the website chat widget shows (lib/webchat/capabilities.ts WEBCHAT_FILE_TYPES). */
const WEBCHAT_ACCEPT = { image: WEBCHAT_IMAGE_TYPES.join(","), document: WEBCHAT_PDF };

function SendMediaForm({
  cfg,
  allNodes,
  currentKey,
  onUpdateConfig,
  webchat = false,
  messenger = false,
  t,
}: {
  cfg: SendMediaCfg;
  allNodes: BuilderNode[];
  currentKey: string;
  onUpdateConfig: (patch: Record<string, unknown>) => void;
  /** A website chat flow: photos and PDFs only, and a PDF shows as its name (no caption). */
  webchat?: boolean;
  /** A Messenger flow: the file types Messenger shows, and no audio (publishing refuses an audio step). */
  messenger?: boolean;
  t: ReturnType<typeof useTranslations>;
}) {
  const tMessenger = useTranslations("Flows.messenger");
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);

  const mediaType = cfg.media_type ?? "image";
  const isDocument = mediaType === "document";
  const displayName =
    cfg.filename ||
    (cfg.media_url ? cfg.media_url.split("/").pop() ?? "" : "");

  const handleFile = useCallback(
    async (file: File) => {
      if (file.size > MEDIA_MAX_BYTES) {
        toast.error(
          t("fileTooLarge", { size: (file.size / 1024 / 1024).toFixed(1) }),
        );
        return;
      }
      setUploading(true);
      try {
        // Account-scoped upload (path `account-<id>/...`) — see
        // uploadAccountMedia + migration 020's flow-media RLS policy.
        const { publicUrl } = await uploadAccountMedia(FLOW_MEDIA_BUCKET, file);
        // Patch all fields in one call so the form doesn't re-render
        // with a half-uploaded state.
        onUpdateConfig({
          media_url: publicUrl,
          filename: file.name,
        });
        toast.success(t("fileUploaded"));
      } catch (err) {
        const msg = err instanceof Error ? err.message : t("uploadFailed");
        toast.error(msg);
      } finally {
        setUploading(false);
      }
    },
    [onUpdateConfig, t],
  );

  const handleClear = () => {
    onUpdateConfig({ media_url: "", filename: "" });
  };

  return (
    <>
      <div>
        <label className="mb-1 block text-xs text-muted-foreground">{t("mediaTypeLabel")}</label>
        <Select
          value={mediaType}
          onValueChange={(v) => {
            // Changing type clears the existing file — the bucket
            // accepts different MIME sets per type and a previously
            // uploaded PDF can't be sent as an image.
            onUpdateConfig({
              media_type: v as NonNullable<SendMediaCfg["media_type"]>,
              media_url: "",
              filename: "",
            });
          }}
        >
          <SelectTrigger className="bg-muted">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="image">{messenger ? tMessenger("imageLabel") : t("imageLabel")}</SelectItem>
            {!webchat && <SelectItem value="video">{messenger ? tMessenger("videoLabel") : t("videoLabel")}</SelectItem>}
            <SelectItem value="document">
              {t("documentLabel")}
            </SelectItem>
            {!webchat && (!messenger || mediaType === "audio") && <SelectItem value="audio">{t("audioLabel")}</SelectItem>}
          </SelectContent>
        </Select>
      </div>

      <div>
        <label className="mb-1 block text-xs text-muted-foreground">{t("fileLabel")}</label>
        {cfg.media_url ? (
          <div className="flex items-center gap-2 rounded-xl border border-border/70 bg-muted px-3 py-2 text-xs">
            <Paperclip className="h-3.5 w-3.5 shrink-0 text-cyan-400" />
            <a
              href={cfg.media_url}
              target="_blank"
              rel="noopener noreferrer"
              className="min-w-0 flex-1 truncate text-foreground hover:text-cyan-300"
              title={displayName || cfg.media_url}
            >
              {displayName || cfg.media_url}
            </a>
            <button
              type="button"
              onClick={handleClear}
              className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
              aria-label={t("removeFile")}
              disabled={uploading}
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        ) : (
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            disabled={uploading}
            className="flex w-full items-center justify-center gap-2 rounded-md border border-dashed border-border bg-card px-3 py-4 text-xs text-muted-foreground transition-colors hover:border-border hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-60"
          >
            {uploading ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                {t("uploading")}
              </>
            ) : (
              <>
                <Upload className="h-3.5 w-3.5" />
                {t("clickToUpload")}
              </>
            )}
          </button>
        )}
        <input
          ref={fileInputRef}
          type="file"
          accept={webchat ? WEBCHAT_ACCEPT[isDocument ? "document" : "image"] : messenger ? MESSENGER_ACCEPT[mediaType] : MEDIA_ACCEPT[mediaType]}
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void handleFile(f);
            // Reset so picking the same file twice still fires onChange.
            e.target.value = "";
          }}
        />
      </div>

      {!(webchat && isDocument && !cfg.caption) && <TextRow
        label={t("captionLabel")}
        value={cfg.caption ?? ""}
        onChange={(v) => onUpdateConfig({ caption: v })}
        rows={2}
        variables={{ nodes: allNodes, currentKey }}
      />}

      {isDocument && (
        <div>
          <label className="mb-1 block text-xs text-muted-foreground">
            {t("filenameLabel")}
          </label>
          <Input
            value={cfg.filename ?? ""}
            onChange={(e) => onUpdateConfig({ filename: e.target.value })}
            placeholder={t("filenamePlaceholder")}
            className="bg-muted text-xs"
          />
        </div>
      )}

      <NextNodeRow
        value={cfg.next_node_key ?? ""}
        allNodes={allNodes}
        currentKey={currentKey}
        onChange={(v) => onUpdateConfig({ next_node_key: v })}
        label={t("advanceAfterSending")}
      />
    </>
  );
}
