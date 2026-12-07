"use client";

/**
 * Flow-wide settings in the editor's Settings popover: what an off-script
 * reply does, the default fallback message sent with it and, when the
 * workspace has several WhatsApp
 * numbers, which one the flow triggers on (saved at once through
 * PUT /api/flows/[id]/number, separately from the editor's Save).
 * The test numbers (Instagram: usernames) a draft runs for are in
 * TestModeFields, opened from the editor's ⋮ menu (Test mode).
 */

import { useState } from "react";
import { Loader2, Upload, X } from "lucide-react";
import { toast } from "sonner";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { OptionSelect } from "@/components/ui/option-select";
import { InfoHint } from "@/components/ui/info-hint";
import { resolveFallbackPolicy } from "@/lib/flows/fallback";
import type { FallbackMessage, FlowRow } from "@/lib/flows/types";
import { uploadAccountMedia } from "@/lib/storage/upload-media";
import { authFetch } from "@/lib/auth/client";
import { NumberSelect } from "@/components/settings/numbers/number-select";
import { useWhatsAppNumbers } from "@/components/settings/numbers/use-whatsapp-numbers";
import { useFlowEditor } from "./flow-editor-state";
import { FLOW_MEDIA_BUCKET, MEDIA_ACCEPT } from "./forms/node-config-form";

const label = "mb-1 block text-xs text-muted-foreground";
const help = "mt-1 text-[11px] text-muted-foreground";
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

export function FlowSettings() {
  const { state, setState, flow, triggerNumber, setTriggerNumber } = useFlowEditor();
  const tHeader = useTranslations("Flows.header");
  const t = useTranslations("Flows.menuFallback");
  const tn = useTranslations("whatsappNumbers");
  const { numbers: whatsappNumbers } = useWhatsAppNumbers();
  const [savingNumber, setSavingNumber] = useState(false);

  const saveTriggerNumber = async (next: string | null) => {
    setSavingNumber(true);
    const saved = await persistTriggerNumber(flow.id, triggerNumber, next, setTriggerNumber);
    setSavingNumber(false);
    if (!saved) toast.error(tn("picker.flowNumberSaveFailed"));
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

  return (
    <div className="space-y-4 px-6 py-2 text-sm">
      {/* Internal note about the flow (moved here from under the title to give the canvas the room). */}
      <div>
        <label htmlFor="flow-description" className={label}>{tHeader("descriptionLabel")}</label>
        <Input id="flow-description" value={state.description}
          onChange={(e) => setState((s) => ({ ...s, description: e.target.value }))}
          placeholder={tHeader("descriptionPlaceholder")} className="h-9 rounded-xl border-transparent bg-muted! shadow-none text-[13px]" />
      </div>

      {(whatsappNumbers.length > 1 || triggerNumber !== null) && (
        <div>
          <label htmlFor="flow-trigger-number" className={label}>{tn("picker.triggersOn")}</label>
          <NumberSelect id="flow-trigger-number" numbers={whatsappNumbers} value={triggerNumber}
            onChange={(next) => void saveTriggerNumber(next)} emptyLabel={tn("picker.allNumbers")}
            disabled={savingNumber} className="h-9 w-full rounded-xl bg-muted px-2.5 text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-ring/50" />
          <p className={help}>{tn("picker.triggersOnHelp")}</p>
        </div>
      )}

      <div>
        <div className="flex flex-wrap items-center gap-2">
          <span id="flow-fallback-label">{t("label")}</span>
          <OptionSelect aria-labelledby="flow-fallback-label" className="w-auto rounded-xl border-transparent bg-muted! shadow-none" value={resolveFallbackPolicy(policy).on_unknown_reply}
            onValueChange={(value) => setState((previous) => ({ ...previous, fallback_policy: { ...previous.fallback_policy,
              on_unknown_reply: value as FlowRow["fallback_policy"]["on_unknown_reply"],
            } }))}
            options={[
              { value: "reprompt", label: t("reprompt") },
              { value: "handoff", label: t("handoff") },
              { value: "ignore", label: t("ignore") },
              { value: "ai", label: t("ai") },
            ]} />
        </div>
        {/* The help describes the option picked. */}
        <p className="mt-1 text-xs text-muted-foreground">{FALLBACK_HELP[resolveFallbackPolicy(policy).on_unknown_reply] ? t(FALLBACK_HELP[resolveFallbackPolicy(policy).on_unknown_reply]!) : t("help")}</p>
      </div>

      <div>
        <label htmlFor="fallback-text" className={label}>{t("messageLabel")}</label>
        <Textarea id="fallback-text" rows={2} value={message.text ?? ""} maxLength={1024}
          onChange={(e) => setMessage({ text: e.target.value })} className="rounded-xl border-transparent bg-muted! shadow-none text-[13px]" />
        <div className="mt-2 flex flex-wrap items-center gap-2">
          {message.media_url ? (
            <span className="inline-flex items-center gap-1 rounded-full border border-border bg-muted px-2 py-0.5 text-xs">
              {t(message.media_type === "video" ? "videoAttached" : "imageAttached")}
              <button type="button" aria-label={t("removeMedia")} onClick={() => setMessage({ media_type: undefined, media_url: undefined })}>
                <X className="size-3" />
              </button>
            </span>
          ) : (
            (["image", "video"] as const).map((kind) => (
              <label key={kind} className="hover:bg-muted inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg border border-border px-2.5 text-[13px] transition-colors has-focus-visible:ring-2 has-focus-visible:ring-ring/50">
                {uploading ? <Loader2 className="size-3 animate-spin" /> : <Upload className="size-3" />}
                {t(kind === "image" ? "addImage" : "addVideo")}
                <input type="file" className="sr-only" accept={MEDIA_ACCEPT[kind]} disabled={uploading}
                  onChange={(e) => { const file = e.target.files?.[0]; if (file) void upload(file, kind); e.target.value = ""; }} />
              </label>
            ))
          )}
        </div>
        <p className={help}>{t("messageHelp")}</p>
      </div>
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
          {usernameIssue && <p className="mt-1 text-[10px] text-amber-500">{tUsers(usernameIssue)}</p>}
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
