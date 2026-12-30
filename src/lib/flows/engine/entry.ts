// Flow engine, entry group: moved out of engine.ts (batch 5) without changes; engine.ts re-exports the public names.
import { adClickMatch, byPrecedence, defaultReplyApplies, defaultReplyForAccount, igAdClickMatch, isTestContact, isTestUsername, keywordTriggerMatches, orderReceivedMatch, outsideHoursApplies, refTriggerMatch, shareToStoryMatches, sharedPostMatches, storyReplyMatches, templateReplyMatch, type InstagramInboundFacts } from "../triggers";
import { instagramRefExtrasEnabled } from "../extra-steps-flag";
import { igDefaultReplyV2Enabled, instagramConfig, instagramSharedPostTriggerEnabled } from "@/lib/instagram/config";
import { decodePostback } from "@/lib/instagram/postback-payloads";
import { getWorkerPrisma } from "@/lib/db/prisma";
import { withTenant } from "@/lib/db/tenant";
import { scheduleFor } from "@/lib/inbox/hours";
import { DEFAULT_INBOX_SETTINGS, type HoursSchedule } from "@/lib/inbox/working-hours";
import { effectiveFlow, loadPublishedVersions, type EffectiveFlow, type FlowVersionRow } from "../versions";
import { effectiveTriggers } from "../flow-triggers";
import { flowSettingsForEngine, placeIn } from "../settings";
import { intentMatches, type IntentCandidate } from "@/lib/ai/intent-match";
import { instagramAutomationAllowed } from "@/lib/contacts/channel-consent";
import { triggerAvailableOn, type ConversationChannel } from "@/lib/channels/capabilities";
import { defaultReplyDays, type ButtonReplyTriggerConfig, type FlowRow, type ParsedInbound, type KeywordTriggerConfig, type TemplateReplyTriggerConfig, type AdClickTriggerConfig, type DefaultReplyTriggerConfig, type OutsideHoursTriggerConfig, type IgShareToStoryTriggerConfig, type IgSharedPostTriggerConfig, type IgStoryMentionTriggerConfig, type IgRefTriggerConfig, type IgStoryReplyTriggerConfig, type FirstInboundTriggerConfig, type TriggerFrequency } from "../types";
import { entryTriggerTexts, messageText } from "./helpers";
import { rulesIntoFlowsEnabled } from "../contact-event-start";
import { type AdminClient, entryLimitAllows, flowListensOnConversation, frequencyAllows, storedInstagramFacts } from "./run";
import { messengerAutomationRefusal } from "@/lib/messenger/automation";
import { isWebchat } from "@/lib/webchat/channel-guard";
import { webchatFlowsEnabled } from "@/lib/webchat/config";
import { commentReplyDelaySeconds } from "./start";

/** left-e: whether this website chat's visitor sent the pre-chat form, on any of its visits. */
async function prechatSubmitted(accountId: string, conversationId: string): Promise<boolean> {
  const [row] = await withTenant({ accountId, role: "owner" }, (tx) => tx.$queryRaw<{ sent: boolean }[]>`
    SELECT EXISTS(SELECT 1 FROM web_chat_sessions s JOIN conversations c ON c.account_id=s.account_id AND c.contact_id=s.contact_id
      WHERE s.account_id=${accountId}::uuid AND c.id=${conversationId}::uuid AND c.channel='webchat' AND s.lead_at IS NOT NULL) AS sent`, getWorkerPrisma());
  return row?.sent === true;
}

const wantsPrechat = (trigger: { trigger_type: string; config: unknown }): boolean =>
  trigger.trigger_type === "first_inbound_message" && (trigger.config as FirstInboundTriggerConfig | null)?.webchat_when === "prechat_submitted";

type EntryMatch = { flow: EffectiveFlow; vars: Record<string, string>; version?: FlowVersionRow; delaySeconds?: number;
  /** v3.3-b: a once-limited trigger matched: its flow runs once per person in this many days (1: once per 24 hours). */
  everyDays?: number };

export async function findEntryFlow(
  db: AdminClient,
  accountId: string,
  conversationId: string,
  contactId: string,
  message: ParsedInbound,
  isFirstInbound: boolean,
  contactDigits: () => Promise<string>,
  /** Stage 5: the contact's stored Instagram username on this conversation (lowercase), for test-username drafts. */
  contactUsername: () => Promise<string> = async () => "",
  /** This message created the contact (contact_created triggers). */
  isNewContact = false,
  /** Only keyword triggers: a written-out voice note, whose audio the other triggers already saw (v1.5-b). */
  keywordsOnly = false,
): Promise<EntryMatch | null> {
  // A tap used to be rejected outright here, on the reasoning that
  // interactive replies are responses to existing prompts. That holds
  // only while a prompt is outstanding — and this function runs solely
  // when the conversation has NO active run, so there is nothing the tap
  // could be answering. What it actually blocked was issue #490: an
  // *automation* sends the buttons, the customer taps one, and the flow
  // whose keyword matches that button never starts. Retyping the label
  // by hand worked, which is the tell — same words, different envelope.

  // The inbound's channel and number are its conversation's (one conversation
  // per contact and number, or per contact and Instagram account). Always read:
  // an Instagram conversation must never start a WhatsApp-only flow.
  const { data, error } = await db.from("conversations").select("channel, whatsapp_config_id, instagram_account_id")
    .eq("account_id", accountId).eq("id", conversationId).maybeSingle();
  if (error) return null;
  const row = data as { channel?: string | null; whatsapp_config_id?: string | null; instagram_account_id?: string | null } | null;
  // Website chat starts flows only behind WEBCHAT_FLOWS_ENABLED (left-e).
  const webchat = isWebchat(row?.channel);
  if (webchat && !webchatFlowsEnabled()) return null;
  // Messenger only with its switch, the plan and without a STOP there (v2.3-g).
  const messenger = row?.channel === "messenger";
  if (messenger && await messengerAutomationRefusal(accountId, contactId)) return null;
  const conversation = {
    channel: (webchat ? "webchat" : messenger ? "messenger" : row?.channel === "instagram" ? "instagram" : "whatsapp") as ConversationChannel,
    whatsappConfigId: row?.whatsapp_config_id ?? null,
  };
  const instagramAccountId = row?.instagram_account_id ?? null;
  // Stage 5: a contact unsubscribed on Instagram starts no flow there (5D's consent; the START keyword runs before this).
  if (conversation.channel === "instagram" && !(await instagramAutomationAllowed(accountId, contactId))) return null;

  // Instagram: one of our own postback codes (a conversation starter, opt-in
  // or follow-check tap that found no run to answer) offers only its title;
  // the code itself is not something the customer said. WhatsApp is unchanged.
  const ourPostback = conversation.channel === "instagram" && message.kind === "interactive_reply"
    && decodePostback(message.reply_id) !== null;
  const candidates = ourPostback && message.kind === "interactive_reply"
    ? [message.reply_title].filter((v) => Boolean(v && v.trim()))
    : entryTriggerTexts(message);

  // Active flows, plus drafts being tested (only those with test numbers, or
  // on Instagram test usernames, are fetched); both sets are small. A testing
  // draft runs its own row, so only the conversation channel's drafts and
  // legacy 'any' ones are read (Stage 1). An active flow runs its published
  // version, whose scope can differ from the row's (a draft moved before
  // Stage 1 locked published scopes), so the active query is not narrowed by
  // the row's scope: flowListensOnConversation below decides on the scope each
  // flow runs on.
  const scopes = [conversation.channel, "any"];
  const instagram = conversation.channel === "instagram";
  const [active, drafts, usernameDrafts] = await Promise.all([
    db.from("flows").select("*").eq("account_id", accountId).eq("status", "active").order("created_at", { ascending: true }),
    // A website visitor or Messenger customer has neither a number nor a username to test with, so no draft runs there.
    webchat || messenger ? Promise.resolve({ data: [] as FlowRow[], error: null })
      : db.from("flows").select("*").eq("account_id", accountId).eq("status", "draft").neq("test_numbers", []).in("channel_scope", scopes).order("created_at", { ascending: true }),
    // Stage 5: an Instagram draft runs for its test usernames.
    instagram
      ? db.from("flows").select("*").eq("account_id", accountId).eq("status", "draft").neq("test_usernames", []).in("channel_scope", scopes).order("created_at", { ascending: true })
      : Promise.resolve({ data: [] as FlowRow[], error: null }),
  ]);
  if (active.error || drafts.error || usernameDrafts.error) return null;
  const draftRows = new Map<string, FlowRow>();
  for (const f of [...((drafts.data ?? []) as FlowRow[]), ...((usernameDrafts.data ?? []) as FlowRow[])]) draftRows.set(f.id, f);
  const testing = [...draftRows.values()].filter((f) => f.status === "draft"
    && ((f.test_numbers ?? []).length > 0 || (instagram && (f.test_usernames ?? []).length > 0)));
  const digits = testing.some((f) => (f.test_numbers ?? []).length > 0) ? await contactDigits() : "";
  const username = instagram && testing.some((f) => (f.test_usernames ?? []).length > 0) ? await contactUsername() : "";
  // An active flow matches on its published version (Phase 12); one not yet
  // versioned (deploy-window straggler) matches on its draft, as before.
  const live = ((active.data ?? []) as FlowRow[]).filter((f) => f.status === "active");
  const versionIds = live.map((f) => f.published_version_id).filter((id): id is string => Boolean(id));
  const versions = versionIds.length ? await loadPublishedVersions(accountId, versionIds) : new Map<string, FlowVersionRow>();
  const versionOf = new Map<string, FlowVersionRow>();
  const liveFlows: EffectiveFlow[] = [];
  for (const f of live) {
    if (!f.published_version_id) {
      console.warn("[flows] unversioned active flow", { flowId: f.id });
      liveFlows.push(f);
      continue;
    }
    const version = versions.get(f.published_version_id);
    if (!version || version.flow_id !== f.id) continue;
    versionOf.set(f.id, version);
    liveFlows.push(effectiveFlow(f, version));
  }
  const candidatesByStatus: EffectiveFlow[] = [
    ...liveFlows,
    ...testing.filter((f) => isTestContact(f, digits) || isTestUsername(f, username)),
  ];
  if (!candidatesByStatus.length) return null;
  // A06: keyword replies switched off count for words, written or spoken, never for a tap. A failed read throws and the job tries again.
  const { keywordRepliesOff, flowOrder } = await flowSettingsForEngine(accountId);
  const place = placeIn(flowOrder);
  const tapped = message.kind === "interactive_reply" || (message.kind === "text" && message.tap === true);
  const wordsOff = keywordRepliesOff && !tapped;
  // Stage 5: a flow listens on its primary trigger and each of its extra
  // triggers (effectiveTriggers; Instagram flows only). Every trigger is
  // ordered by its own tier, so a flow's story-reply trigger still outranks
  // another flow's keyword. Without extra triggers this is exactly the
  // per-flow order of byPrecedence, as before.
  const typed = byPrecedence(candidatesByStatus.filter((f) => flowListensOnConversation(f, conversation)).flatMap((flow) =>
    effectiveTriggers(flow)
      .filter((trigger, i) => i === 0 || triggerAvailableOn(trigger.trigger_type, conversation.channel))
      .map((trigger) => ({ flow, trigger, trigger_type: trigger.trigger_type, created_at: flow.created_at, status: flow.status }))), (p) => place(p.flow.id))
    .filter((p) => (p.trigger_type === "keyword" ? !wordsOff : !keywordsOnly));
  if (webchat) {
    // "Pre-chat form sent" is the more specific of the two new-chat triggers: it is tried before a plain "New website chat".
    const firsts = typed.filter((p) => p.trigger_type === "first_inbound_message");
    const ordered = [...firsts.filter((p) => wantsPrechat(p.trigger)), ...firsts.filter((p) => !wantsPrechat(p.trigger))];
    typed.forEach((p, i) => { if (p.trigger_type === "first_inbound_message") typed[i] = ordered.shift()!; });
  }
  let prechat: Promise<boolean> | undefined;
  const found = (flow: EffectiveFlow, vars: Record<string, string>) => ({ flow, vars, version: versionOf.get(flow.id) });
  /** A match of a trigger with a frequency; insertRun counts a limited one again, under its lock. */
  const foundOnce = (flow: EffectiveFlow, frequency: TriggerFrequency | undefined, days = 1): EntryMatch =>
    ({ ...found(flow, {}), ...(frequency === "once_per_24h" ? { everyDays: days } : {}) });
  // Story replies and mentions, and (Stage 3) the ref link or ad a chat was opened from, are read from the stored message (Instagram only).
  const needsFacts = instagram &&
    typed.some((p) => p.trigger_type === "ig_story_reply" || p.trigger_type === "ig_story_mention" || p.trigger_type === "default_reply"
      || p.trigger_type === "ig_ref" || p.trigger_type === "ad_click" || p.trigger_type === "ig_share_to_story"
      || p.trigger_type === "ig_shared_post");
  const storedFacts: InstagramInboundFacts = needsFacts ? await storedInstagramFacts(db, accountId, conversationId, message.meta_message_id) : {};
  // Flag off: a share to story is treated as any other unrecognised attachment (the default reply still applies), exactly as before Stage 4.
  const shareFacts: InstagramInboundFacts = storedFacts.shareToStory && !instagramConfig()?.shareToStoryEnabled
    ? { ...storedFacts, shareToStory: undefined } : storedFacts;
  // v2.4-b: switch off, a shared post is any other share (the default reply still applies), exactly as before.
  const igFacts: InstagramInboundFacts = shareFacts.sharedPost && !instagramSharedPostTriggerEnabled()
    ? { ...shareFacts, sharedPost: undefined } : shareFacts;
  // An Instagram account with a live default reply of its own skips the workspace-wide one.
  const accountHasOwnDefaultReply = instagramAccountId !== null && typed.some((p) => p.trigger_type === "default_reply"
    && (p.trigger.config as DefaultReplyTriggerConfig | null)?.instagram_account_id === instagramAccountId);
  // The chat's working hours (v3.0-c switch off: the workspace's), read at most once and only for an outside_hours trigger.
  // A failed read counts as open: an away flow then stays quiet rather than firing by mistake.
  let hours: Promise<HoursSchedule> | undefined;
  const workingHours = () => (hours ??= withTenant({ accountId, role: "owner" }, (tx) => scheduleFor(tx, accountId, { kind: "conversation", conversationId }), getWorkerPrisma())
    .catch(() => {
      console.error("[flows] working hours lookup failed", { accountId });
      return DEFAULT_INBOX_SETTINGS;
    }));
  // Stage 5: keyword triggers matched by meaning wait until every exact trigger
  // failed, and are asked once (one AI call for all of them) before default_reply.
  const intents: Array<{ flow: EffectiveFlow; candidate: IntentCandidate }> = [];
  let intentsAsked = false;
  const askIntents = async (): Promise<{ flow: EffectiveFlow; vars: Record<string, string>; version?: FlowVersionRow } | null> => {
    if (intentsAsked || !intents.length) return null;
    intentsAsked = true;
    const text = message.kind === "text" && !ourPostback ? message.text.trim() : "";
    if (!text) return null;
    let flowId: string | null = null;
    try {
      flowId = await intentMatches(accountId, message.meta_message_id, text, intents.map((i) => i.candidate));
    } catch {
      // No match on any failure: the default reply still applies. Never the text.
      console.error("[flows] intent match failed", { accountId });
    }
    const hit = flowId ? intents.find((i) => i.flow.id === flowId) : undefined;
    return hit ? found(hit.flow, {}) : null;
  };
  /** Every flow this message matches, best first; asked for one at a time, so nothing runs past the one that starts. */
  async function* matches(): AsyncGenerator<EntryMatch> {
    for (const { flow, trigger } of typed) {
      const config = trigger.config as unknown;
      if (trigger.trigger_type === "ig_story_reply") {
        if (storyReplyMatches(igFacts, messageText(message), config as IgStoryReplyTriggerConfig)) yield found(flow, {});
      } else if (trigger.trigger_type === "ig_story_mention") {
        const cfg = config as IgStoryMentionTriggerConfig;
        if (igFacts.storyMention && await frequencyAllows(db, accountId, flow.id, contactId, cfg?.frequency)) yield foundOnce(flow, cfg?.frequency);
      } else if (trigger.trigger_type === "ig_share_to_story") {
        // Stage 4: dark until a live capture shows Meta delivers the event (the flag; a flow stored while it is off never fires).
        const cfg = config as IgShareToStoryTriggerConfig;
        if (instagramConfig()?.shareToStoryEnabled && shareToStoryMatches(igFacts, cfg, instagramAccountId)
          && await frequencyAllows(db, accountId, flow.id, contactId, cfg?.frequency)) yield foundOnce(flow, cfg?.frequency);
      } else if (trigger.trigger_type === "ig_shared_post") {
        // v2.4-b: any post or reel shared into the DM, behind IG_SHARE_TRIGGER_ENABLED (a flow stored while it is off never fires).
        // The trigger's reply delay holds the first step like a comment trigger's (engine.ts startNewRun).
        const cfg = config as IgSharedPostTriggerConfig;
        if (instagramSharedPostTriggerEnabled() && sharedPostMatches(igFacts, cfg, instagramAccountId)
          && await frequencyAllows(db, accountId, flow.id, contactId, cfg?.frequency)) {
          yield { ...foundOnce(flow, cfg?.frequency), delaySeconds: commentReplyDelaySeconds(cfg ?? {}) };
        }
      } else if (trigger.trigger_type === "default_reply") {
        // Lowest tier (triggers.ts): reached only when no other flow matched (and no intent).
        const meant = await askIntents();
        if (meant) yield meant;
        const cfg = config as DefaultReplyTriggerConfig;
        if (!defaultReplyForAccount(cfg, instagramAccountId, accountHasOwnDefaultReply)) continue;
        // v3.3-b: switch off, a number of days is once per 24 hours and story replies are answered, exactly as before.
        const v2 = igDefaultReplyV2Enabled();
        const days = v2 ? defaultReplyDays(cfg) : null;
        const frequency = days ? "once_per_24h" : cfg?.frequency;
        if (defaultReplyApplies(message, igFacts, ourPostback, v2 && cfg?.skip_story_replies === true)
          && await frequencyAllows(db, accountId, flow.id, contactId, frequency, days ?? 1)) yield foundOnce(flow, frequency, days ?? 1);
      } else if (trigger.trigger_type === "contact_created") {
        // The message that created the contact (above first_inbound_message, triggers.ts).
        if (isNewContact) yield found(flow, {});
      } else if (trigger.trigger_type === "outside_hours") {
        // Between first_inbound_message and default_reply: a keyword meant by intent still wins.
        const meant = await askIntents();
        if (meant) yield meant;
        const cfg = config as OutsideHoursTriggerConfig;
        if (outsideHoursApplies(message, await workingHours(), ourPostback)
          && await frequencyAllows(db, accountId, flow.id, contactId, cfg?.frequency)) yield foundOnce(flow, cfg?.frequency);
      } else if (trigger.trigger_type === "order_received") {
        const vars = orderReceivedMatch(message);
        if (vars) yield found(flow, vars);
      } else if (trigger.trigger_type === "ig_ref") {
        // A chat opened from a ref link (Instagram only: flowListensOnConversation keeps it off WhatsApp).
        const vars = refTriggerMatch(igFacts, config as IgRefTriggerConfig, instagramAccountId, instagramRefExtrasEnabled());
        if (vars) yield found(flow, vars);
      } else if (trigger.trigger_type === "ad_click") {
        // Only a click-to-WhatsApp ad (not a boosted post), or on Instagram a
        // click-to-Direct ad; an active run already took the message before
        // this point (no preemption).
        const cfg = config as AdClickTriggerConfig;
        const vars = instagram ? igAdClickMatch(igFacts, cfg) : adClickMatch(message, cfg);
        if (vars) yield found(flow, vars);
      } else if (trigger.trigger_type === "button_reply") {
        // P3 row 10 (Rules into Flows): a tap no run was waiting for, by its exact id (the rule trigger
        // interactive_reply). Never one of our own Instagram postback codes. Dark while the flag is off.
        const ids = (config as ButtonReplyTriggerConfig | null)?.reply_ids;
        if (rulesIntoFlowsEnabled() && message.kind === "interactive_reply" && !ourPostback && Array.isArray(ids)
          && ids.includes(message.reply_id)) yield found(flow, {});
      } else if (trigger.trigger_type === "template_reply") {
        const vars = templateReplyMatch(message, config as TemplateReplyTriggerConfig);
        if (vars) yield found(flow, vars);
      } else if (trigger.trigger_type === "keyword") {
        const cfg = config as KeywordTriggerConfig;
        if (cfg?.match_type === "intent") {
          // Refused at publish on website chat; never an AI call for an anonymous message.
          if (webchat) continue;
          // One held back by its entry limit is not offered to the AI, so another meaning can still win.
          if (typeof cfg.intent === "string" && cfg.intent.trim() && await entryLimitAllows(accountId, flow, contactId)) intents.push({ flow, candidate: { flowId: flow.id, intent: cfg.intent.trim() } });
          continue;
        }
        for (const text of candidates) {
          if (await keywordTriggerMatches(text, cfg)) yield found(flow, {});
        }
      } else if (trigger.trigger_type === "first_inbound_message" && isFirstInbound) {
        // Also reachable by a tap now: a broadcast template with a
        // quick-reply button can genuinely be what prompts a contact's
        // first-ever inbound. The automations dispatcher has always
        // treated a tap that way (the webhook pushes
        // `first_inbound_message` regardless of envelope) — flows were
        // the inconsistent half.
        if (webchat && wantsPrechat(trigger) && !(await (prechat ??= prechatSubmitted(accountId, conversationId)))) continue;
        yield found(flow, {});
      }
      // 'manual' triggers do not auto-start from inbound messages; comment triggers start from comments;
      // tag_added starts from the tag writer (startTagAddedFlows).
    }
    const last = await askIntents();
    if (last) yield last;
  }
  // A05: a flow its entry limit holds back counts as not matching; the next match is tried.
  for await (const entry of matches()) if (await entryLimitAllows(accountId, entry.flow, contactId)) return entry;
  return null;
}

// ============================================================
// Node executors — each handles ONE node type. send_buttons and
// send_list also persist `last_prompt_message_id` so the inbox
// thread can quote the prompt the customer is replying to.
// ============================================================

/** Backlog 71: whether this tap starts a flow made for exactly that button (its two triggers come before every other a tap can match). */
export async function buttonStartsFlow(db: AdminClient, chat: { accountId: string; conversationId: string; contactId: string }, message: ParsedInbound): Promise<boolean> {
  if (message.kind !== "interactive_reply") return false;
  const entry = await findEntryFlow(db, chat.accountId, chat.conversationId, chat.contactId, message, false, async () => "");
  return !!entry && effectiveTriggers(entry.flow).some((t) => t.trigger_type === "template_reply" ? templateReplyMatch(message, t.config) !== null
    : t.trigger_type === "button_reply" && (t.config.reply_ids ?? []).includes(message.reply_id));
}
