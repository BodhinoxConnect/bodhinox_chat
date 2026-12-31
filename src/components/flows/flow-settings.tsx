"use client";

/**
 * Flow-wide settings in the editor's Settings popover: what an off-script
 * reply does, the default fallback message sent with it and, when the
 * workspace has several WhatsApp
 * numbers, which one the flow triggers on (saved at once through
 * PUT /api/flows/[id]/number, separately from the editor's Save), and how
 * often one person may enter the flow (A05).
 * The test numbers (Instagram: usernames) a draft runs for are in
 * TestModeFields, opened from the editor's ⋮ menu (Test mode).
 */

import { useState } from "react";
import { ImageIcon, Loader2, Video, X } from "lucide-react";
import { toast } from "sonner";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { OptionSelect } from "@/components/ui/option-select";
import { InfoHint } from "@/components/ui/info-hint";
import { FLOW_ENTRY_LIMIT_MAX_HOURS, resolveFallbackPolicy, validEntryLimit } from "@/lib/flows/fallback";
import type { FallbackMessage, FlowEntryLimit, FlowRow } from "@/lib/flows/types";
import { uploadAccountMedia } from "@/lib/storage/upload-media";
import { authFetch } from "@/lib/auth/client";
import { cn } from "@/lib/utils";
import { NumberSelect } from "@/components/settings/numbers/number-select";
import { useWhatsAppNumbers } from "@/components/settings/numbers/use-whatsapp-numbers";
import { useFlowEditor } from "./flow-editor-state";
import { ToFillNote } from "./to-fill-note";
import { FLOW_MEDIA_BUCKET, MEDIA_ACCEPT } from "./forms/node-config-form";
import { MESSENGER_ACCEPT } from "@/lib/messenger/composer";

const label = "mb-1.5 block text-xs font-medium text-muted-foreground";
const help = "mt-1.5 text-xs leading-snug text-muted-foreground";
const section = "text-[13px] font-semibold text-foreground";
const field = "rounded-xl border-transparent bg-muted! text-[13px] shadow-none";
/** Help for the off-script reply option picked (AI uses the general help). */
const FALLBACK_HELP: Partial<Record<string, "helpReprompt" | "helpHandoff" | "helpIgnore">> = { reprompt: "helpReprompt", handoff: "helpHandoff", ignore: "helpIgnore" };

/**
 * Shows `next` at once, saves it, and puts `previous` back if the save
 * fails. `set` is the editor-level setter, so the saved number outlives
 * the popover. Returns whether the server took it.
 */
export async function persistTriggerNumber(
  flowId: string,
  previous: string | null,
  next: string | null,
  set: (value: string | null) => void,
): Promise<boolean> {
  set(next);
  try {
    const res = await authFetch(`/api/flows/${encodeURIComponent(flowId)}/number`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ whatsapp_config_id: next }),
    });
    if (res.ok) return true;
  } catch {
    // Falls through to the rollback.
  }
  set(previous);
  return false;
}

/** Instagram usernames: letters, digits, dots and underscores, up to 30. */
const USERNAME = /^[a-z0-9._]{1,30}$/;
export const MAX_TEST_USERNAMES = 3;

/**
 * Reads the "Test usernames" field: lowercase, no @, de-duplicated, at most
 * three. `invalid` lists the entries that are not usernames (they are dropped).
 */
export function parseTestUsernames(raw: string): { list: string[]; invalid: string[]; tooMany: boolean } {
  const entries = raw.split(/[,\s]+/).map((u) => u.trim().replace(/^@+/, "").toLowerCase()).filter(Boolean);
  const valid = [...new Set(entries.filter((u) => USERNAME.test(u)))];
  return { list: valid.slice(0, MAX_TEST_USERNAMES), invalid: entries.filter((u) => !USERNAME.test(u)), tooMany: valid.length > MAX_TEST_USERNAMES };
}

/** Where the publish check reports a wrong entry limit. */
const ENTRY_LIMIT_FIELD = "fallback_policy.entry_limit";
const HOURS = { hours: 1, days: 24 } as const;
type EntryUnit = keyof typeof HOURS;

/** `count` hours or days as whole hours, kept between 1 hour and 365 days. */
export function entryLimitHours(count: number, unit: EntryUnit): number {
  return Math.min(Math.max(Math.round(count), 1) * HOURS[unit], FLOW_ENTRY_LIMIT_MAX_HOURS);
}

/**
 * A05: how often one person may enter the flow: no limit, once ever, or once in some hours or days. Only a valid
 * limit is written (the server refuses another one with the whole draft), and "no limit" takes the key away.
 */
function EntryLimitSection() {
  const { state, setState, issues } = useFlowEditor();
  const t = useTranslations("Flows.menuFallback");
  const tForm = useTranslations("Flows.builder.form");
  const raw = (state.fallback_policy as { entry_limit?: unknown }).entry_limit;
  const hours = validEntryLimit(raw) && raw !== "once_ever" ? raw : null;
  const mode = raw === undefined ? "none" : raw === "once_ever" ? "once" : "wait";
  const [hoursPicked, setHoursPicked] = useState(false);
  const unit: EntryUnit = hours !== null && (hoursPicked || hours % 24 !== 0) ? "hours" : "days";
  // What is being typed, while the field has the focus; it may be empty or too large until then.
  const [typed, setTyped] = useState<string | null>(null);
  const issue = issues?.find((i) => i.field === ENTRY_LIMIT_FIELD)?.message;

  const save = (limit: FlowEntryLimit | undefined) =>
    setState((s) => {
      const fallback_policy = { ...s.fallback_policy };
      if (limit === undefined) delete fallback_policy.entry_limit;
      else fallback_policy.entry_limit = limit;
      return { ...s, fallback_policy };
    });

  return (
    <section className="flex flex-col gap-3">
      <h3 id="flow-entry-title" className={section}>{t("sectionEntry")}</h3>
      <div>
        <OptionSelect aria-labelledby="flow-entry-title" invalid={!!issue} className="w-full rounded-xl border-transparent bg-muted! shadow-none" value={mode}
          onValueChange={(value) => { setTyped(null); save(value === "once" ? "once_ever" : value === "wait" ? hours ?? 24 : undefined); }}
          options={[
            { value: "none", label: t("entryNone") },
            { value: "once", label: t("entryOnce") },
            { value: "wait", label: t("entryWait") },
          ]} />
        {mode === "wait" && (
          <div className="mt-2 flex gap-2">
            <Input type="number" inputMode="numeric" min={1} max={FLOW_ENTRY_LIMIT_MAX_HOURS / HOURS[unit]} step={1} aria-label={t("entryTime")}
              aria-invalid={issue ? true : undefined} aria-describedby={issue ? "flow-entry-error flow-entry-help" : "flow-entry-help"}
              value={typed ?? (hours === null ? "" : hours / HOURS[unit])}
              // The unit stays as it is while the author types: "24" on the way to "240" hours is not one day.
              onChange={(e) => { setTyped(e.target.value); setHoursPicked(unit === "hours"); if (Number(e.target.value) >= 1) save(entryLimitHours(Number(e.target.value), unit)); }}
              onBlur={() => setTyped(null)} className={field} />
            <OptionSelect aria-label={tForm("delayUnit")} className="w-32 shrink-0 rounded-xl border-transparent bg-muted! shadow-none" value={unit}
              onValueChange={(value) => { setTyped(null); setHoursPicked(value === "hours"); save(entryLimitHours(hours === null ? 1 : hours / HOURS[unit], value as EntryUnit)); }}
              options={[{ value: "hours", label: tForm("unit_hours") }, { value: "days", label: tForm("unit_days") }]} />
          </div>
        )}
        {issue && <p id="flow-entry-error" className="mt-1.5 text-xs text-destructive">{issue}</p>}
        <p id="flow-entry-help" className={help}>{t("entryHelp")}</p>
      </div>
    </section>
  );
}

export function FlowSettings() {
  const { state, setState, flow, triggerNumber, setTriggerNumber, numberAnswered, entryLimit, issues, channelScope } = useFlowEditor();
  const messenger = channelScope === "messenger";
  const tHeader = useTranslations("Flows.header");
  const t = useTranslations("Flows.menuFallback");
  const tn = useTranslations("whatsappNumbers");
  const { numbers: whatsappNumbers } = useWhatsAppNumbers();
  const [savingNumber, setSavingNumber] = useState(false);

  // With the switch off, a wrong stored limit still blocks Set live: show it, and keep it here while it is being corrected.
  const limitWrong = issues?.some((i) => i.field === ENTRY_LIMIT_FIELD) ?? false;
  const [limitWasWrong, setLimitWasWrong] = useState(limitWrong);
  if (limitWrong && !limitWasWrong) setLimitWasWrong(true);

  const saveTriggerNumber = async (next: string | null) => {
    setSavingNumber(true);
    const saved = await persistTriggerNumber(flow.id, triggerNumber, next, setTriggerNumber);
    setSavingNumber(false);
    if (saved) numberAnswered();
    else toast.error(tn("picker.flowNumberSaveFailed"));
  };
  const policy = state.fallback_policy as FlowRow["fallback_policy"];
  const message = (policy.fallback_message ?? { text: "" }) as FallbackMessage;
  const [uploading, setUploading] = useState(false);

  // Built from the latest state, so an upload finishing late keeps text typed meanwhile.
  const setMessage = (patch: Partial<FallbackMessage>) =>
    setState((s) => {
      const next = { ...((s.fallback_policy.fallback_message ?? { text: "" }) as FallbackMessage), ...patch };
      // An empty message is no message: store nothing rather than an invalid one.
      const empty = !next.text?.trim() && !next.media_url;
      return { ...s, fallback_policy: { ...s.fallback_policy, fallback_message: empty ? undefined : next } };
    });

  const upload = async (file: File, kind: "image" | "video") => {
    setUploading(true);
    try {
      const { publicUrl } = await uploadAccountMedia(FLOW_MEDIA_BUCKET, file);
      setMessage({ media_type: kind, media_url: publicUrl });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("uploadFailed"));
    } finally {
      setUploading(false);
    }
  };

  const onUnknown = resolveFallbackPolicy(policy).on_unknown_reply;

  return (
    <div data-support-area="automation.flow-builder.settings" className="flex flex-col gap-4 px-6 pt-1 pb-3 text-sm">
      <ToFillNote place="settings" />
      <section className="flex flex-col gap-3">
        <h3 className={section}>{t("sectionFlow")}</h3>
        {/* Internal note about the flow (moved here from under the title to give the canvas the room). */}
        <div>
          <label htmlFor="flow-description" className={label}>{tHeader("descriptionLabel")}</label>
          <Textarea id="flow-description" rows={2} value={state.description}
            onChange={(e) => setState((s) => ({ ...s, description: e.target.value }))}
            placeholder={tHeader("descriptionPlaceholder")} className={cn(field, "max-h-28 min-h-16 resize-none [field-sizing:content]")} />
        </div>

        {/* No WhatsApp number to choose for a Messenger flow. */}
        {!messenger && (whatsappNumbers.length > 1 || triggerNumber !== null) && (
          <div>
            <label htmlFor="flow-trigger-number" className={label}>{tn("picker.triggersOn")}</label>
            <NumberSelect id="flow-trigger-number" numbers={whatsappNumbers} value={triggerNumber}
              onChange={(next) => void saveTriggerNumber(next)} emptyLabel={tn("picker.allNumbers")}
              disabled={savingNumber} className="h-9 w-full rounded-xl border-transparent bg-muted px-3 text-[13px] outline-none focus-visible:ring-3 focus-visible:ring-ring/50" />
            <p className={help}>{tn("picker.triggersOnHelp")}</p>
          </div>
        )}
      </section>

      {(entryLimit || limitWrong || limitWasWrong) && (
        <>
          <div aria-hidden className="h-px bg-border" />
          <EntryLimitSection />
        </>
      )}

      <div aria-hidden className="h-px bg-border" />

      <section className="flex flex-col gap-3">
        <h3 className={section}>{t("sectionReplies")}</h3>
        <div>
          <span id="flow-fallback-label" className={label}>{t("label")}</span>
          <OptionSelect aria-labelledby="flow-fallback-label" className="w-full rounded-xl border-transparent bg-muted! shadow-none" value={onUnknown}
            onValueChange={(value) => setState((previous) => ({ ...previous, fallback_policy: { ...previous.fallback_policy,
              on_unknown_reply: value as FlowRow["fallback_policy"]["on_unknown_reply"],
            } }))}
            options={[
              { value: "reprompt", label: t("reprompt") },
              { value: "handoff", label: t("handoff") },
              { value: "ignore", label: t("ignore") },
              { value: "ai", label: t("ai") },
            ]} />
          {/* The help describes the option picked. */}
          <p className={help}>{FALLBACK_HELP[onUnknown] ? t(FALLBACK_HELP[onUnknown]!) : t("help")}</p>
        </div>

        <div>
          <label htmlFor="fallback-text" className={label}>{t("messageLabel")}</label>
          {/* One composer: the text and its image or video in one box with one focus ring. */}
          <div className="rounded-xl bg-muted transition-shadow has-[textarea:focus-visible]:ring-3 has-[textarea:focus-visible]:ring-ring/50">
            <Textarea id="fallback-text" rows={2} value={message.text ?? ""} maxLength={1024}
              onChange={(e) => setMessage({ text: e.target.value })}
              className="max-h-40 min-h-12 resize-none border-transparent bg-transparent! text-[13px] shadow-none [field-sizing:content] focus-visible:border-transparent focus-visible:ring-0" />
            <div className="flex flex-wrap items-center gap-1.5 border-t border-border/60 px-2 py-1.5">
              {message.media_url ? (
                <span className="inline-flex h-7 items-center gap-1.5 rounded-full bg-card px-2.5 text-xs shadow-sm">
                  {message.media_type === "video" ? <Video className="size-3.5" /> : <ImageIcon className="size-3.5" />}
                  {t(message.media_type === "video" ? "videoAttached" : "imageAttached")}
                  <button type="button" aria-label={t("removeMedia")} className="-mr-1 rounded-full p-0.5 text-muted-foreground hover:text-foreground"
                    onClick={() => setMessage({ media_type: undefined, media_url: undefined })}>
                    <X className="size-3" />
                  </button>
                </span>
              ) : (
                (["image", "video"] as const).map((kind) => (
                  <label key={kind} className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-lg px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-card hover:text-foreground has-focus-visible:ring-2 has-focus-visible:ring-ring/50">
                    {uploading ? <Loader2 className="size-3.5 animate-spin" /> : kind === "image" ? <ImageIcon className="size-3.5" /> : <Video className="size-3.5" />}
                    {t(kind === "image" ? "addImage" : "addVideo")}
                    <input type="file" className="sr-only" accept={(messenger ? MESSENGER_ACCEPT : MEDIA_ACCEPT)[kind]} disabled={uploading}
                      onChange={(e) => { const file = e.target.files?.[0]; if (file) void upload(file, kind); e.target.value = ""; }} />
                  </label>
                ))
              )}
            </div>
          </div>
          <p className={help}>{t("messageHelp")}</p>
        </div>
      </section>
    </div>
  );
}

/**
 * Test mode (AU10): while the flow is a draft it runs only for these numbers
 * (Instagram: usernames), with real messages; the editor's ⋮ menu opens it
 * and the status pill then reads "Testing". Saved with the draft (autosave).
 */
export function TestModeFields() {
  const { state, setState, channelScope } = useFlowEditor();
  const tUsers = useTranslations("Flows.testUsernames");
  const t = useTranslations("Flows.menuFallback");
  const tLive = useTranslations("Flows.liveTest");
  const instagram = channelScope === "instagram";
  const [usernames, setUsernames] = useState((state.test_usernames ?? []).join(", "));
  const [usernameIssue, setUsernameIssue] = useState<"invalid" | "limit" | null>(null);
  const [numbers, setNumbers] = useState((state.test_numbers ?? []).join(", "));

  const commitNumbers = () => {
    const list = numbers.split(/[,\n]/).map((n) => n.replace(/\D/g, "")).filter(Boolean).slice(0, 3);
    setNumbers(list.join(", "));
    setState((s) => ({ ...s, test_numbers: list }));
  };

  const commitUsernames = () => {
    const { list, invalid, tooMany } = parseTestUsernames(usernames);
    setUsernameIssue(invalid.length ? "invalid" : tooMany ? "limit" : null);
    setUsernames(list.join(", "));
    setState((s) => ({ ...s, test_usernames: list }));
  };

  return (
    <div className="space-y-4 text-sm">
      {state.status === "draft" && instagram && (
        <div>
          <div className="flex items-center gap-0.5">
            <label htmlFor="test-usernames" className="block text-xs text-muted-foreground">{tUsers("label")}</label>
            <InfoHint text={tUsers("help")} />
          </div>
          <Input id="test-usernames" value={usernames} placeholder={tUsers("placeholder")}
            aria-invalid={usernameIssue ? true : undefined}
            onChange={(e) => setUsernames(e.target.value)} onBlur={commitUsernames}
            onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); commitUsernames(); } }}
            className="rounded-xl border-transparent bg-muted! shadow-none font-mono text-xs" />
          {usernameIssue && <p className="mt-1 text-[10px] text-amber-700 dark:text-amber-400">{tUsers(usernameIssue)}</p>}
          {(state.test_usernames ?? []).length > 0 && (
            <Button type="button" variant="ghost" size="sm" className="mt-1 h-7 px-2 text-xs"
              onClick={() => { setUsernames(""); setUsernameIssue(null); setState((s) => ({ ...s, test_usernames: [] })); }}>
              {t("stopTesting")}
            </Button>
          )}
        </div>
      )}

      {state.status === "draft" && !instagram && (
        <div>
          {/* A live test: these numbers get real messages. It is not the dry run, which sends nothing. */}
          <div className="flex items-center gap-0.5">
            <label htmlFor="test-numbers" className="block text-xs text-muted-foreground">{tLive("label")}</label>
            <InfoHint text={tLive("help")} />
          </div>
          <Input id="test-numbers" value={numbers} placeholder="919876543210, 14155550100"
            onChange={(e) => setNumbers(e.target.value)} onBlur={commitNumbers}
            onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); commitNumbers(); } }}
            className="rounded-xl border-transparent bg-muted! shadow-none font-mono text-xs" />
          {(state.test_numbers ?? []).length > 0 && (
            <Button type="button" variant="ghost" size="sm" className="mt-1 h-7 px-2 text-xs"
              onClick={() => { setNumbers(""); setState((s) => ({ ...s, test_numbers: [] })); }}>
              {t("stopTesting")}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
