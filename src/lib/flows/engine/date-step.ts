// Flow engine, the Date answer of an Ask question step (V1 P3 row 11). The rules are the pure
// helper's (../date-answer.ts); this file reads the business's day and working hours and sends the
// "Pick a date" calendar or the "type it" hint. Nothing here logs what the customer wrote, a form
// token or a date.
import { getWorkerPrisma } from "@/lib/db/prisma";
import { withTenant } from "@/lib/db/tenant";
import { scheduleFor } from "@/lib/inbox/hours";
import { DEFAULT_INBOX_SETTINGS, type HoursSchedule } from "@/lib/inbox/working-hours";
import { DATE_PICKER_FIELD, readyCalendarForm } from "@/lib/whatsapp/forms/date-calendar";
import { FormSendError, sendForm } from "@/lib/whatsapp/forms/send";
import { flowSend, runChannel } from "../channel-send";
import { appDateLanguage, dateWords, decideDateReply, readDateAnswer, todayIn, usesDateAnswer, type DateReply } from "../date-answer";
import type { FlowNodeRow, FlowRunRow, ParsedInbound } from "../types";
import { interpolateVars, textValues } from "./control";
import { messageText } from "./helpers";
import { type AdminClient, logEvent } from "./run";

/** The calendar form's body text: Meta's limit on a flow message body. */
const FORM_BODY_MAX = 1024;

/** True when the node is an Ask question with the Date answer options (old date steps are not). */
export function isDateAnswerNode(node: FlowNodeRow): boolean {
  return node.node_type === "collect_input" && usesDateAnswer(node.config as Record<string, unknown>);
}

/** A form submission this run's date step asked for: the calendar it sent, on its own trusted session. */
export function isOwnCalendarSubmission(run: FlowRunRow, node: FlowNodeRow, message: ParsedInbound): boolean {
  return message.kind === "form" && message.trusted && message.flow_run_id === run.id && message.node_key === node.node_key
    && isDateAnswerNode(node);
}

/** The business's today and working hours. A failed read uses the defaults: India time, always open. */
async function businessDay({ account_id: accountId, conversation_id }: FlowRunRow): Promise<HoursSchedule & { today: string }> {
  const schedule: HoursSchedule = await withTenant({ accountId, role: "owner" }, (tx) => scheduleFor(tx, accountId, { kind: "conversation", conversationId: conversation_id ?? "" }), getWorkerPrisma())
    .catch(() => {
      console.error("[flows] date step settings lookup failed", { accountId });
      return DEFAULT_INBOX_SETTINGS;
    });
  return { ...schedule, today: todayIn(schedule.timezone) };
}

/**
 * A reply to a Date answer step: a tap, a typed day or the calendar's day, checked against the
 * step's allowed days on the server. Null when the node is not a Date answer step (the old path).
 */
export async function dateReplyFor(run: FlowRunRow, node: FlowNodeRow, message: ParsedInbound): Promise<DateReply | null> {
  if (!isDateAnswerNode(node)) return null;
  const answer = readDateAnswer(node.config as Record<string, unknown>);
  const { today, working_hours: hours, holidays } = await businessDay(run);
  const decide = (input: Parameters<typeof decideDateReply>[0]) => decideDateReply(input, answer, today, hours, undefined, holidays);
  if (message.kind === "interactive_reply") return decide({ tap: message.reply_id });
  if (message.kind === "form") {
    if (!isOwnCalendarSubmission(run, node, message)) return { kind: "invalid" };
    const picked = message.answers[DATE_PICKER_FIELD];
    return typeof picked === "string" ? decide({ picked }) : { kind: "invalid" };
  }
  if (message.kind === "order") return { kind: "invalid" };
  return decide({ text: messageText(message) });
}

/**
 * A05: a stored day as this Date answer step would take it now, or null. Only a real date counts: a stored "tomorrow"
 * meant the day after it was written.
 */
export async function knownDateFor(run: FlowRunRow, node: FlowNodeRow, stored: string): Promise<{ day: string; text: string } | null> {
  const { today, working_hours: hours, holidays } = await businessDay(run);
  const reply = decideDateReply({ picked: stored }, readDateAnswer(node.config as Record<string, unknown>), today, hours, undefined, holidays);
  return reply.kind === "answer" ? reply : null;
}

/**
 * "Pick a date" (WhatsApp) or "Other date" (Instagram) was tapped: the number's calendar form when
 * it is Ready, tied to this run and step, else a hint to type the date. One send per inbound message,
 * so a redelivered tap never sends twice. A failure is logged; the step keeps waiting either way.
 */
export async function sendDatePicker(db: AdminClient, run: FlowRunRow, node: FlowNodeRow, inboundMessageId: string): Promise<void> {
  const words = dateWords(appDateLanguage());
  const key = `flow-date:${run.id}:${node.node_key}:${inboundMessageId}`;
  try {
    const formId = (await runChannel(run)) === "whatsapp" ? await readyCalendarForm(run.account_id, run.conversation_id!) : null;
    if (formId) {
      const prompt = String((node.config as { prompt_text?: unknown }).prompt_text ?? "");
      const ws = await textValues(run, prompt);
      const body = (interpolateVars(prompt, run.vars, ws).trim() || words.pick).slice(0, FORM_BODY_MAX);
      try {
        const { whatsappMessageId } = await sendForm({
          accountId: run.account_id, userId: run.user_id, sender: "bot", role: "owner", conversationId: run.conversation_id!,
          formId, cta: words.pick, body, intentKey: key, flowRunId: run.id, nodeKey: node.node_key,
        });
        await logEvent(db, run.id, "form_sent", node.node_key, { form_id: formId, whatsapp_message_id: whatsappMessageId, date_calendar: true });
        return;
      } catch (err) {
        // A refusal sends nothing (the form went unpublished, the window closed...): the hint goes instead.
        if (!(err instanceof FormSendError)) throw err;
        await logEvent(db, run.id, "error", node.node_key, { reason: "date_calendar_refused", code: err.code });
      }
    }
    const base = { accountId: run.account_id, userId: run.user_id, conversationId: run.conversation_id!, contactId: run.contact_id! };
    const { whatsapp_message_id } = await flowSend(run, `${key}:type`, { kind: "text", args: { ...base, text: words.typeIt } });
    await logEvent(db, run.id, "message_sent", node.node_key, { node_type: "date_type_hint", whatsapp_message_id });
  } catch (err) {
    await logEvent(db, run.id, "error", node.node_key, { reason: "date_picker_send_failed", detail: err instanceof Error ? err.name : "unknown" });
  }
}
