// Flow engine: the "Send SMS" step (v2.3-b). The person gets the SMS on their own number, whatever the chat's window says.
//   sent, or left to its own sms.send job (closed hours, "too many calls"): the run goes on
//   the week's marketing limit is reached: skipped, as a template step does
//   refused for certain: SmsRefusedError, so the Failed path is offered; an unclear outcome never offers it and is never sent again
// The switch off: the step is skipped with a run event. Events hold codes only, never the text, a value or the number.
import { SmsRefusedError } from "@/lib/sms/errors";
import { sendAutomatedSms } from "@/lib/sms/automated";
import { smsCampaignsEnabled } from "@/lib/sms/config";
import type { SmsReasonCode } from "@/lib/sms/types";
import { botRepliesPaused, BotRepliesPausedError } from "@/lib/whatsapp/bot-pause";
import { hasPlaceholder, smsStepValues } from "../sms-step";
import type { FlowNodeRow, FlowRunRow } from "../types";
import { interpolateVars, textValues } from "./control";
import { type AdminClient, logEvent } from "./run";

export async function sendSmsStep(db: AdminClient, run: FlowRunRow, node: FlowNodeRow): Promise<void> {
  if (!smsCampaignsEnabled()) return logEvent(db, run.id, "error", node.node_key, { reason: "sms_off", node_type: "send_sms" });
  // A person took over the chat: this step ends the run as every other send does.
  if (run.conversation_id && await botRepliesPaused(run.account_id, run.conversation_id)) throw new BotRepliesPausedError();
  if (!run.contact_id) throw new SmsRefusedError("no_phone");
  const values = Object.entries(smsStepValues(node.config));
  const texts = values.flatMap(([name, v]) => (v.type === "static" ? [[name, v.value] as const] : []));
  const ws = await textValues(run, texts.map(([, text]) => text).join("\n"));
  const outcome = await sendAutomatedSms({
    accountId: run.account_id, contactId: run.contact_id, templateId: String(node.config.sms_template_id), source: "flow", sourceRef: run.id,
    key: `flow:${run.id}:${node.node_key}:${run.transition_seq ?? 0}:${run.reprompt_count}`,
    values: Object.fromEntries(texts.map(([name, text]) => [name, interpolateVars(text, run.vars, ws)])),
    stopLinks: values.flatMap(([name, v]) => (v.type === "stop_link" ? [name] : [])),
    customerValues: texts.flatMap(([name, text]) => (hasPlaceholder(text) ? [name] : [])),
    onHold: "queue",
  });
  if (outcome.kind === "refused") throw new SmsRefusedError(outcome.reason);
  if (outcome.kind === "limit") return logEvent(db, run.id, "limit_reached", node.node_key, { reason: "marketing_limit" });
  if (outcome.kind === "waits") return logEvent(db, run.id, "limit_reached", node.node_key, { reason: "sms_waits", until: outcome.until.toISOString() });
  return logEvent(db, run.id, "message_sent", node.node_key, { node_type: "send_sms" });
}

/** Refusals about this one person. Without a Failed path the run goes on without the SMS, as after a template the person opted out of. */
const ABOUT_THE_PERSON: ReadonlySet<SmsReasonCode> = new Set(["no_consent", "opted_out", "contact_blocked", "no_phone"]);
export const smsNotForPerson = (error: unknown): SmsReasonCode | null =>
  (error instanceof SmsRefusedError && ABOUT_THE_PERSON.has(error.code) ? error.code : null);
