"use client";

/**
 * Settings for the Stage 2 triggers, mounted by the trigger panel:
 * - a comment on a post (`ig_comment`): account, which posts (any, chosen,
 *   the next one, or (v2.4-d) the post with a caption code), include / exclude keywords with their modes, (v3.3-a) one
 *   forgiven typing mistake, a second list and suggested keywords, and 0–3 (5) public replies;
 * - a reply to a story (`ig_story_reply`): stories, keywords, reactions;
 * - a story mention (`ig_story_mention`) and the default reply
 *   (`default_reply`): how often per person; on Instagram the default reply
 *   can be one account's own (2+ accounts); (v3.3-b) it may wait 1 to 90 days and leave story replies out;
 * - (Stage 3) a comment on a Live broadcast (`ig_live_comment`): account and
 *   keywords; a ref link (`ig_ref`): account, ref keys and the links to share.
 * - (v2.4-b) a post or reel shared into the DM (`ig_shared_post`): account,
 *   any post or (left-c) chosen posts, how often per person and a wait before the first reply.
 * Every list is capped as the author types (ig-trigger-config.ts).
 */

import { useState } from "react";
import { Copy, X } from "lucide-react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";

import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { DEFAULT_REPLY_DAYS_MAX, defaultReplyDays, IG_TRIGGER_LIMITS, type IgCommentFrequency, type IgKeywordMode, type IgPostScope, type IgPublicReplyWhen, type TriggerFrequency } from "@/lib/flows/types";
import { refLinkUrl } from "@/lib/instagram/ref-links";
import { IgKeywordEditor } from "./ig-keyword-editor";
import { IgPostPicker, useAdCommentsEnabled, useBackupPublicReplyEnabled, useCaptionCodeEnabled, useCommentMatchV2Enabled, useCommentSellingEnabled, useDefaultReplyV2Enabled, useInstagramAccounts, usePublicReplyV2Enabled, useSharedPostTriggerEnabled, type PickerAccount } from "./ig-post-picker";
import { CaptionCodeStatus } from "./caption-code-status";
import { NextPostStatus } from "./next-post-status";
import { useOptionalFlowEditor } from "../flow-editor-state";
import { Button } from "@/components/ui/button";
import { IgReplyVariants } from "./ig-reply-variants";
import { KeywordSuggestions } from "./keyword-suggestions";
import { useCan } from "@/hooks/use-can";
import { usesCommentMatchV2 } from "@/lib/instagram/comment-matching";
import { maxReplyVariants } from "../nodes/ig-node-config";
import { addIds, addKeywords, addRefKeys, commentMode, commentModes, readStrings, replyDelayParts, setAnyAd, setOptional, setPostScope, setPublicReplies, setReplyDelay, setTriggerAccount, toggleMedia, type ReplyDelayUnit } from "./ig-trigger-config";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { FieldError } from "../forms/fields";
import { FLOW_TRIGGER_LIMITS, IG_REF_DATA_EXAMPLE } from "@/lib/flows/types";
import { RefQrButtons } from "@/components/instagram/ref-link-extras";

type Config = Record<string, unknown>;
type Props = { config: Config; onChange: (c: Config) => void };
const label = "text-muted-foreground mb-1 block text-xs";
const help = "text-muted-foreground mt-1 text-[10px]";
const ANY = "__any__";

const mode = (value: unknown): IgKeywordMode => (value === "exact" ? "exact" : "contains");
const withoutKey = (config: Config, key: string): Config => {
  const next = { ...config };
  delete next[key];
  return next;
};

/** "All connected accounts" or one account; hidden when the workspace has at most one and none is set. */
function AccountSelect({ id, config, onChange, accounts }: Props & { id: string; accounts: PickerAccount[] }) {
  const t = useTranslations("Flows.triggers.igComment");
  const line = useCommentSellingEnabled();
  const value = typeof config.instagram_account_id === "string" ? config.instagram_account_id : ANY;
  if (accounts.length <= 1 && value === ANY) return null;
  return (
    <div>
      <label htmlFor={id} className={label}>{t("account")}</label>
      <Select value={value} onValueChange={(v) => onChange(setTriggerAccount(config, v === ANY ? null : v, new Date(), line))}>
        <SelectTrigger id={id} className="bg-muted"><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value={ANY}>{t("anyAccount")}</SelectItem>
          {accounts.map((a) => <SelectItem key={a.id} value={a.id}>{a.label}</SelectItem>)}
          {value !== ANY && !accounts.some((a) => a.id === value) && <SelectItem value={value}>{value}</SelectItem>}
        </SelectContent>
      </Select>
    </div>
  );
}

export function FrequencyField({ id, config, onChange }: Props & { id: string }) {
  const t = useTranslations("Flows.triggers.frequency");
  const value: TriggerFrequency = config.frequency === "once_per_24h" ? "once_per_24h" : "every_time";
  return (
    <div>
      <label htmlFor={id} className={label}>{t("label")}</label>
      <Select value={value} onValueChange={(frequency) => onChange({ ...config, frequency })}>
        <SelectTrigger id={id} className="bg-muted">
          {/* The words, not the stored value (once_per_24h). */}
          <SelectValue>{(v: string) => (v === "once_per_24h" ? t("oncePer24h") : t("everyTime"))}</SelectValue>
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="every_time">{t("everyTime")}</SelectItem>
          <SelectItem value="once_per_24h">{t("oncePer24h")}</SelectItem>
        </SelectContent>
      </Select>
    </div>
  );
}

const MessageAccessNote = () => <p className={help}>{useTranslations("Flows.triggers")("needsMessageAccess")}</p>;

/**
 * How often a default reply answers one person: the two shared choices and (v3.3-b) every 1 to 90 days, which is stored
 * beside "once per 24 hours", its meaning while IG_DEFAULT_REPLY_V2_ENABLED is off. An emptied box is stored as 0, which
 * cannot be set live, so the choice does not change by itself.
 */
function DefaultReplyFrequencyField({ config, onChange, enabled }: Props & { enabled: boolean | null }) {
  const t = useTranslations("Flows.triggers.frequency");
  const tr = useTranslations("Flows.triggers.defaultReply");
  const everyDays = config.every_days !== undefined;
  const value = everyDays ? "every_days" : config.frequency === "once_per_24h" ? "once_per_24h" : "every_time";
  const setDays = (every_days: number) => onChange({ ...config, frequency: "once_per_24h" satisfies TriggerFrequency, every_days });
  const wrong = everyDays && defaultReplyDays(config) === null;
  return (
    <div className="space-y-3">
      <div>
        <label htmlFor="trigger-frequency" className={label}>{t("label")}</label>
        <Select value={value} onValueChange={(next) => { if (next === "every_days") setDays(7); else onChange({ ...withoutKey(config, "every_days"), frequency: next }); }}>
          <SelectTrigger id="trigger-frequency" className="bg-muted"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="every_time">{t("everyTime")}</SelectItem>
            <SelectItem value="once_per_24h">{t("oncePer24h")}</SelectItem>
            {(enabled === true || everyDays) && <SelectItem value="every_days">{tr("everyDays")}</SelectItem>}
          </SelectContent>
        </Select>
      </div>
      {everyDays && (
        <div>
          <label htmlFor="trigger-every-days" className={label}>{tr("days")}</label>
          <Input id="trigger-every-days" type="number" inputMode="numeric" min={1} max={DEFAULT_REPLY_DAYS_MAX} className="bg-muted w-24"
            value={typeof config.every_days === "number" && config.every_days !== 0 ? config.every_days : ""} aria-invalid={wrong ? true : undefined}
            aria-describedby={`${wrong ? "trigger-every-days-error " : ""}trigger-every-days-help`} onChange={(e) => setDays(Number(e.target.value))} />
          <FieldError id="trigger-every-days-error" message={wrong ? tr("badEveryDays", { max: DEFAULT_REPLY_DAYS_MAX }) : undefined} />
          <p id="trigger-every-days-help" className={help}>{tr("daysHelp", { max: DEFAULT_REPLY_DAYS_MAX })}</p>
        </div>
      )}
    </div>
  );
}

export function DefaultReplyTriggerFields({ config, onChange, instagram }: Props & { instagram: boolean }) {
  const t = useTranslations("Flows.triggers.defaultReply");
  const accounts = useInstagramAccounts();
  const showAccount = instagram && (accounts.length > 1 || typeof config.instagram_account_id === "string");
  const scope = useOptionalFlowEditor()?.channelScope ?? (instagram ? "instagram" : "whatsapp");
  const v2 = useDefaultReplyV2Enabled();
  // Only an Instagram chat has story replies; a website chat has neither choice. A saved one always shows, so it can be
  // taken off; the publish checks above the form say when it does not work.
  const hasStories = scope === "instagram" || scope === "any";
  const skipStory = config.skip_story_replies === true;
  const frequency = <DefaultReplyFrequencyField config={config} onChange={onChange} enabled={scope === "webchat" ? null : v2} />;
  return (
    <div className="space-y-3 md:col-span-2">
      <p className="text-muted-foreground text-xs">{t("help")}</p>
      {showAccount ? (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          <AccountSelect id="trigger-ig-account" config={config} onChange={onChange} accounts={accounts} />
          {frequency}
        </div>
      ) : (
        <div className="max-w-xs">{frequency}</div>
      )}
      {((hasStories && v2 === true) || skipStory) && (
        <div>
          <label className="flex min-h-8 cursor-pointer items-center gap-2 text-xs pointer-coarse:min-h-11">
            <Checkbox checked={skipStory} aria-invalid={skipStory && !hasStories ? true : undefined} aria-describedby="trigger-skip-story-help"
              onCheckedChange={(on) => onChange(setOptional(config, "skip_story_replies", on === true ? true : null))} />
            {t("skipStory")}
          </label>
          <p id="trigger-skip-story-help" className={help}>{t("skipStoryHelp")}</p>
        </div>
      )}
      <p className={help}>{t("oneOnly")}</p>
      {showAccount && <p className={help}>{t("accountHelp")}</p>}
    </div>
  );
}

export function IgStoryMentionTriggerFields({ config, onChange }: Props) {
  const t = useTranslations("Flows.triggers.igStoryMention");
  const accounts = useInstagramAccounts();
  return (
    <div className="space-y-3 md:col-span-2">
      <p className="text-muted-foreground text-xs">{t("help")}</p>
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        <AccountSelect id="trigger-ig-account" config={config} onChange={onChange} accounts={accounts} />
        <FrequencyField id="trigger-frequency" config={config} onChange={onChange} />
      </div>
      <MessageAccessNote />
    </div>
  );
}

/**
 * Share-to-Story (Stage 4): someone shares one of the account's posts to their story. Meta may not deliver the
 * event, so while INSTAGRAM_SHARE_TO_STORY_ENABLED is off the editor says it cannot start yet.
 */
export function IgShareToStoryTriggerFields({ config, onChange, enabled }: Props & { enabled: boolean }) {
  const t = useTranslations("Instagram.shareToStory");
  const accounts = useInstagramAccounts();
  return (
    <div className="space-y-3 md:col-span-2">
      <p className="text-muted-foreground text-xs">{t("help")}</p>
      {!enabled && <p className="text-xs text-amber-600 dark:text-amber-400" role="status">{t("notAvailable")}</p>}
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        <AccountSelect id="trigger-ig-account" config={config} onChange={onChange} accounts={accounts} />
        <FrequencyField id="trigger-frequency" config={config} onChange={onChange} />
      </div>
      <MessageAccessNote />
    </div>
  );
}

/**
 * v2.4-b: someone shares a post or reel into a DM (any one, or left-c: chosen ones). Meta's payload is not yet confirmed on a live
 * account, so while IG_SHARE_TRIGGER_ENABLED is off the editor says it cannot start yet.
 */
export function IgSharedPostTriggerFields({ config, onChange }: Props) {
  const t = useTranslations("Instagram.sharedPost");
  const tc = useTranslations("Flows.triggers.igComment");
  const enabled = useSharedPostTriggerEnabled();
  const accounts = useInstagramAccounts();
  const chosen = Array.isArray(config.media_ids);
  const mediaIds = readStrings(config.media_ids);
  const chosenAccount = typeof config.instagram_account_id === "string" ? config.instagram_account_id : null;
  const postsAccount = chosenAccount ?? (accounts.length === 1 ? accounts[0].id : null);
  return (
    <div className="space-y-3 md:col-span-2">
      <p className="text-muted-foreground text-xs">{t("help")}</p>
      {!enabled && <p className="text-xs text-amber-600 dark:text-amber-400" role="status">{t("notAvailable")}</p>}
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        <AccountSelect id="trigger-ig-account" config={config} onChange={onChange} accounts={accounts} />
        <FrequencyField id="trigger-frequency" config={config} onChange={onChange} />
        <div>
          <label htmlFor="trigger-shared-posts" className={label}>{tc("postScope")}</label>
          <Select value={chosen ? "chosen" : "any"} onValueChange={(v) => onChange(v === "chosen" ? { ...config, media_ids: mediaIds } : withoutKey(config, "media_ids"))}>
            <SelectTrigger id="trigger-shared-posts" className="bg-muted"><SelectValue>{(v: string) => tc(v === "chosen" ? "postSpecific" : "postAny")}</SelectValue></SelectTrigger>
            <SelectContent>
              <SelectItem value="any">{tc("postAny")}</SelectItem>
              <SelectItem value="chosen">{tc("postSpecific")}</SelectItem>
            </SelectContent>
          </Select>
        </div>
      </div>
      {chosen && (
        <div>
          <div className="mb-1 flex items-center justify-between">
            <span className={label}>{tc("choosePosts")}</span>
            <span className="text-muted-foreground text-[10px]">{tc("postsChosen", { count: mediaIds.length })}</span>
          </div>
          {postsAccount ? (
            <IgPostPicker key={postsAccount} accountId={postsAccount} selected={mediaIds}
              onToggle={(id) => {
                const next = toggleMedia(config, id);
                // A chosen post pins the trigger to its account.
                onChange(chosenAccount || next === config ? next : { ...next, instagram_account_id: postsAccount });
              }} />
          ) : (
            <p className="text-muted-foreground text-xs">{tc("chooseAccountFirst")}</p>
          )}
          <p className={help}>{t("reelsNote")}</p>
        </div>
      )}
      <ReplyDelayField id="trigger-shared-reply-delay" config={config} onChange={onChange} />
      <MessageAccessNote />
    </div>
  );
}

/** Instagram ids as chips (stories have no picker: Meta lists only live stories). */
function IdChips({ id, ids, max, onChange, placeholder }: {
  id: string; ids: string[]; max: number; onChange: (ids: string[]) => void; placeholder: string;
}) {
  const tb = useTranslations("Flows.builder");
  const [draft, setDraft] = useState("");
  const add = (text = draft) => {
    const next = addIds(ids, text, max);
    if (next.length !== ids.length) onChange(next);
    setDraft("");
  };
  return (
    <div className="border-border bg-muted flex flex-wrap items-center gap-1.5 rounded-md border p-1.5">
      {ids.map((x) => (
        <span key={x} className="border-border bg-muted inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs">
          <span className="font-mono">{x}</span>
          <button type="button" className="-me-1 inline-flex size-5 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-foreground/10 hover:text-foreground focus-visible:outline-2 focus-visible:outline-primary" aria-label={tb("removeKeyword", { keyword: x })} onClick={() => onChange(ids.filter((y) => y !== x))}>
            <X className="size-3" />
          </button>
        </span>
      ))}
      <input id={id} value={draft} inputMode="numeric" disabled={ids.length >= max}
        onChange={(e) => (/[\s,]$/.test(e.target.value) ? add(e.target.value) : setDraft(e.target.value))}
        onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); add(); } }}
        onBlur={() => add()}
        placeholder={ids.length ? "" : placeholder}
        className="min-w-24 flex-1 bg-transparent px-1 font-mono text-sm outline-none" />
    </div>
  );
}

export function IgStoryReplyTriggerFields({ config, onChange }: Props) {
  const t = useTranslations("Flows.triggers.igStoryReply");
  const accounts = useInstagramAccounts();
  const storyIds = readStrings(config.story_ids);
  const [specific, setSpecific] = useState(storyIds.length > 0);
  return (
    <div className="space-y-3 md:col-span-2">
      <p className="text-muted-foreground text-xs">{t("help")}</p>
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        <AccountSelect id="trigger-ig-account" config={config} onChange={onChange} accounts={accounts} />
        <div>
          <label htmlFor="trigger-story-scope" className={label}>{t("storyIds")}</label>
          <Select value={specific ? "specific" : "any"}
            onValueChange={(v) => {
              setSpecific(v === "specific");
              if (v === "any") onChange(withoutKey(config, "story_ids"));
            }}>
            <SelectTrigger id="trigger-story-scope" className="bg-muted"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="any">{t("anyStory")}</SelectItem>
              <SelectItem value="specific">{t("specificStories")}</SelectItem>
            </SelectContent>
          </Select>
        </div>
      </div>
      {specific && (
        <div>
          <IdChips id="trigger-story-ids" ids={storyIds} max={IG_TRIGGER_LIMITS.storyIds} placeholder="17890000000000000"
            onChange={(ids) => onChange(ids.length ? { ...config, story_ids: ids } : withoutKey(config, "story_ids"))} />
          <p className={help}>{t("storyIdsHelp", { max: IG_TRIGGER_LIMITS.storyIds })}</p>
        </div>
      )}
      <IgKeywordEditor id="trigger-story-keywords" label={t("keywords")} help={t("keywordsHelp")}
        keywords={readStrings(config.keywords)} mode={mode(config.match_mode)}
        onChange={({ keywords, mode: match_mode }) => onChange({ ...config, keywords, match_mode })} />
      <label className="flex items-center gap-2 text-xs">
        <Checkbox checked={config.reactions === true} onCheckedChange={(checked) => onChange({ ...config, reactions: checked })} />
        {t("reactions")}
      </label>
      <MessageAccessNote />
    </div>
  );
}

export function IgCommentTriggerFields({ config, onChange }: Props) {
  const t = useTranslations("Flows.triggers.igComment");
  const accounts = useInstagramAccounts();
  const scope: IgPostScope = config.post_scope === "specific" || config.post_scope === "next" || config.post_scope === "caption_code"
    ? config.post_scope : "any";
  // v2.4-d: the caption-code choice shows while the switch is on, or when this trigger already uses it.
  const captionCodeEnabled = useCaptionCodeEnabled();
  const flow = useOptionalFlowEditor()?.flow;
  const flowId = flow?.id ?? null;
  const line = useCommentSellingEnabled();
  const tRef = useTranslations("Flows.triggers.igRef");
  const captionCode = typeof config.caption_code === "string" ? config.caption_code : "";
  const copyCode = () => {
    if (!navigator.clipboard) { toast.error(tRef("copyFailed")); return; }
    void navigator.clipboard.writeText(`#${captionCode}`).then(() => toast.success(tRef("copied")), () => toast.error(tRef("copyFailed")));
  };
  const mediaIds = readStrings(config.media_ids);
  const chosenAccount = typeof config.instagram_account_id === "string" ? config.instagram_account_id : null;
  // Posts belong to one account: the chosen one, or the only one connected.
  const postsAccount = chosenAccount ?? (accounts.length === 1 ? accounts[0].id : null);
  const replies = setPublicReplies(readStrings(config.public_replies));
  const backup = config.public_reply_when === "dm_refused";
  // A trigger already set to "only if refused" keeps the choice while the switch is off, so it can be set back.
  const backupEnabled = useBackupPublicReplyEnabled();
  const showWhen = backupEnabled || backup;
  // v2.4-c: "any of my ads" shows while the switch is on, or when the trigger already has it (marked inactive).
  const adsOn = useAdCommentsEnabled();
  const anyAd = config.any_ad === true;
  const replyV2 = usePublicReplyV2Enabled();
  // v3.3-a: with the switch off the new settings show only where they are saved, so they can be seen and taken out.
  const matchV2 = useCommentMatchV2Enabled();
  const admin = useCan("edit-settings");
  const include = readStrings(config.include_keywords), include2 = readStrings(config.include_keywords_2);
  const includeMode = commentMode(config.include_mode), excludeMode = commentMode(config.exclude_mode);
  const typos = config.include_typos === true;
  const modeHelp = (value: string) => (value === "word" ? t("wordHelp") : value === "starts_with" ? t("startsWithHelp") : undefined);
  const noTypos = includeMode === "exact" || includeMode === "starts_with";
  const lastPost = scope === "specific" ? mediaIds.at(-1) ?? null : null;
  return (
    // Two columns by the form's own width: the canvas shows it in a narrow panel on a wide screen.
    <div className="@container space-y-4 md:col-span-2">
      <p className="text-muted-foreground text-xs">{t("help")}</p>
      <div className="grid grid-cols-1 gap-3 @lg:grid-cols-2">
        <AccountSelect id="trigger-ig-account" config={config} onChange={onChange} accounts={accounts} />
        <div>
          <label htmlFor="trigger-post-scope" className={label}>{t("postScope")}</label>
          <Select value={scope} disabled={anyAd} onValueChange={(v) => onChange(setPostScope(config, v as IgPostScope))}>
            <SelectTrigger id="trigger-post-scope" className="bg-muted"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="any">{t("postAny")}</SelectItem>
              <SelectItem value="specific">{t("postSpecific")}</SelectItem>
              <SelectItem value="next">{t("postNext")}</SelectItem>
              {(captionCodeEnabled || scope === "caption_code") && <SelectItem value="caption_code">{t("postCaptionCode")}</SelectItem>}
            </SelectContent>
          </Select>
          {scope === "next" && <p className={help}>{t("postNextHelp")}</p>}
          {scope === "next" && line && flow && typeof config.next_after === "string" && (
            <NextPostStatus flowId={flow.id} nextAfter={config.next_after} version={`${flow.status}:${flow.published_version_id ?? ""}`}
              onRestart={() => onChange(setPostScope(config, "next"))} />
          )}
          {(adsOn === true || anyAd) && (
            <div className="mt-2">
              <label className="flex items-center gap-2 text-xs">
                <Checkbox checked={anyAd} onCheckedChange={(c) => onChange(setAnyAd(config, c === true))} />
                {t("anyAd")}
              </label>
              <p className={help}>{t("anyAdHelp")}</p>
              {anyAd && adsOn === false && <p className={help}>{t("anyAdInactive")}</p>}
            </div>
          )}
        </div>
      </div>

      {scope === "caption_code" && (
        <div>
          <CaptionCodeStatus flowId={flowId} code={captionCode} enabled={captionCodeEnabled} codeAfter={typeof config.code_after === "string" ? config.code_after : undefined}>
            <span className={label}>{t("captionCode")}</span>
            <div className="flex flex-wrap items-center gap-2">
              <code className="bg-muted rounded px-2 py-1 font-mono text-sm">#{captionCode}</code>
              <Button type="button" variant="outline" size="sm" onClick={copyCode}>
                <Copy className="size-3.5" /> {t("copyCode")}
              </Button>
              <Button type="button" variant="ghost" size="sm" onClick={() => onChange(setPostScope(config, "caption_code"))}>
                {t("newCode")}
              </Button>
            </div>
            <p className={help}>{t("postCaptionCodeHelp", { code: `#${captionCode}` })}</p>
          </CaptionCodeStatus>
        </div>
      )}

      {scope === "specific" && !anyAd && (
        <div>
          <div className="mb-1 flex items-center justify-between">
            <span className={label}>{t("choosePosts")}</span>
            <span className="text-muted-foreground text-[10px]">{t("postsChosen", { count: mediaIds.length })}</span>
          </div>
          {postsAccount ? (
            <IgPostPicker key={postsAccount} accountId={postsAccount} selected={mediaIds}
              onToggle={(id) => {
                const next = toggleMedia(config, id);
                // A chosen post pins the trigger to its account.
                onChange(chosenAccount || next === config ? next : { ...next, instagram_account_id: postsAccount });
              }} />
          ) : (
            <p className="text-muted-foreground text-xs">{t("chooseAccountFirst")}</p>
          )}
        </div>
      )}

      <div className="grid grid-cols-1 gap-3 @lg:grid-cols-2">
        <div className="space-y-3">
          <IgKeywordEditor id="trigger-include" label={t("includeKeywords")} help={[t("includeHelp"), modeHelp(includeMode)].filter(Boolean).join(" ")}
            keywords={include} mode={includeMode} modes={commentModes(matchV2, includeMode)}
            onChange={({ keywords, mode: include_mode }) => onChange({ ...config, include_keywords: keywords, include_mode })} />
          {matchV2 === true && admin && !anyAd && (
            <KeywordSuggestions key={`${postsAccount}:${lastPost}`} accountId={postsAccount} mediaId={lastPost} several={mediaIds.length > 1} keywords={include}
              onAdd={(word) => onChange({ ...config, include_keywords: addKeywords(include, word) })} />
          )}
          {(matchV2 === true || typos) && (
            <div>
              <label className="flex items-center gap-2 text-xs">
                <Checkbox checked={typos} disabled={noTypos && !typos} aria-describedby="trigger-typos-help"
                  onCheckedChange={(on) => onChange(setOptional(config, "include_typos", on === true ? true : null))} />
                {t("typos")}
              </label>
              <p id="trigger-typos-help" className={help}>{t(noTypos ? "typosNotUsed" : "typosHelp")}</p>
            </div>
          )}
          {(include2.length > 0 || (matchV2 === true && include.length > 0 && includeMode !== "exact")) && (
            <IgKeywordEditor id="trigger-include-2" label={t("secondList")} help={t("secondListHelp")}
              error={includeMode === "exact" && include.length > 0 ? t("secondListExact") : undefined}
              keywords={include2} mode={includeMode} modes={[]}
              onChange={({ keywords }) => onChange(setOptional(config, "include_keywords_2", keywords))} />
          )}
        </div>
        <IgKeywordEditor id="trigger-exclude" label={t("excludeKeywords")} help={modeHelp(excludeMode)}
          keywords={readStrings(config.exclude_keywords)} mode={excludeMode} modes={commentModes(matchV2, excludeMode)}
          onChange={({ keywords, mode: exclude_mode }) => onChange({ ...config, exclude_keywords: keywords, exclude_mode })} />
      </div>
      {matchV2 === false && usesCommentMatchV2(config) && <p className="text-xs text-amber-700 dark:text-amber-400" role="status">{t("matchInactive")}</p>}

      {showWhen && (
        <div>
          <PublicReplyWhenField id="trigger-public-reply-when" config={config} onChange={onChange} />
          {backup && backupEnabled === false && <p className={help}>{t("backupInactive")}</p>}
        </div>
      )}
      <div>
        <span className={label}>{t(backup ? "backupReplies" : "publicReplies")}</span>
        <IgReplyVariants id="trigger-public-reply" variants={replies} replyV2={replyV2} placeholder={t("publicReplyPlaceholder")}
          onChange={(next) => onChange({ ...config, public_replies: setPublicReplies(next) })}
          labels={{ add: t("addPublicReply"), remove: (n) => t("removeReply", { n }), variant: (n) => t("replyN", { n }) }} />
        <p className={help}>{t(backup ? "backupRepliesHelp" : replyV2 ? "publicRepliesTurnsHelp" : "publicRepliesHelp", { max: maxReplyVariants(replyV2) })}</p>
      </div>
      <CommentFrequencyField id="trigger-comment-frequency" config={config} onChange={onChange} />
      <ReplyDelayField id="trigger-reply-delay" config={config} onChange={onChange} />
      <MessageAccessNote />
    </div>
  );
}

/**
 * When the public reply is posted: always (the default, stored as no key) or
 * only when Instagram refuses the DM (public_reply_when 'dm_refused', igp-c).
 */
export function PublicReplyWhenField({ id, config, onChange }: Props & { id: string }) {
  const t = useTranslations("Flows.triggers.igComment");
  const value: IgPublicReplyWhen = config.public_reply_when === "dm_refused" ? "dm_refused" : "always";
  return (
    <div>
      <label htmlFor={id} className={label}>{t("publicReplyWhen")}</label>
      <Select value={value} onValueChange={(next) => {
        const rest = withoutKey(config, "public_reply_when");
        onChange(next === "dm_refused" ? { ...rest, public_reply_when: "dm_refused" } : rest);
      }}>
        <SelectTrigger id={id} className="bg-muted">
          <SelectValue>{(v: string) => t(v === "dm_refused" ? "publicReplyDmRefused" : "publicReplyAlways")}</SelectValue>
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="always">{t("publicReplyAlways")}</SelectItem>
          <SelectItem value="dm_refused">{t("publicReplyDmRefused")}</SelectItem>
        </SelectContent>
      </Select>
    </div>
  );
}

/**
 * Which comments start the flow: each person's first on a post (the default,
 * stored as no key) or every matching comment (comment_frequency 'every_comment').
 */
export function CommentFrequencyField({ id, config, onChange }: Props & { id: string }) {
  const t = useTranslations("Flows.triggers.igComment");
  const value: IgCommentFrequency = config.comment_frequency === "every_comment" ? "every_comment" : "first_per_post";
  return (
    <div>
      <label htmlFor={id} className={label}>{t("commentFrequency")}</label>
      <Select value={value} onValueChange={(next) => {
        const rest = { ...config };
        delete rest.comment_frequency;
        onChange(next === "every_comment" ? { ...rest, comment_frequency: "every_comment" } : rest);
      }}>
        <SelectTrigger id={id} className="bg-muted"><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value="first_per_post">{t("frequencyFirst")}</SelectItem>
          <SelectItem value="every_comment">{t("frequencyEvery")}</SelectItem>
        </SelectContent>
      </Select>
      <p className={help}>{t(value === "every_comment" ? "frequencyEveryHelp" : "frequencyFirstHelp")}</p>
    </div>
  );
}

/**
 * Stage 5: "Wait before replying" on a comment trigger, in seconds or
 * minutes, up to 10 minutes. Empty or 0 replies right away.
 */
export function ReplyDelayField({ id, config, onChange }: Props & { id: string }) {
  const t = useTranslations("Flows.triggers.replyDelay");
  const stored = replyDelayParts(config.reply_delay_seconds);
  const [unit, setUnit] = useState<ReplyDelayUnit>(stored.unit);
  const seconds = stored.unit === "minutes" ? stored.amount * 60 : stored.amount;
  const shown = unit === "minutes" ? seconds / 60 : seconds;
  const max = unit === "minutes" ? FLOW_TRIGGER_LIMITS.replyDelaySecondsMax / 60 : FLOW_TRIGGER_LIMITS.replyDelaySecondsMax;
  return (
    <div>
      <label htmlFor={id} className={label}>{t("label")}</label>
      <div className="flex gap-2">
        <Input id={id} type="number" inputMode="numeric" min={0} max={max} placeholder="0" className="bg-muted"
          value={seconds > 0 ? String(Math.round(shown * 100) / 100) : ""}
          onChange={(e) => onChange(setReplyDelay(config, e.target.value === "" ? null : Number(e.target.value), unit))} />
        <Select value={unit} onValueChange={(next) => {
          const nextUnit = next as ReplyDelayUnit;
          setUnit(nextUnit);
          // Keep the same wait in the new unit (whole minutes round up).
          if (seconds > 0) onChange(setReplyDelay(config, nextUnit === "minutes" ? Math.max(1, Math.round(seconds / 60)) : seconds, nextUnit));
        }}>
          <SelectTrigger className="w-32 bg-muted" aria-label={t("label")}><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="seconds">{t("seconds")}</SelectItem>
            <SelectItem value="minutes">{t("minutes")}</SelectItem>
          </SelectContent>
        </Select>
      </div>
      <p className={help}>{seconds > 0 ? t("help") : t("none")}</p>
    </div>
  );
}

/** A comment on a Live broadcast: account and keywords (the first message is a private reply, as for post comments). */
export function IgLiveCommentTriggerFields({ config, onChange }: Props) {
  const t = useTranslations("Flows.triggers.igLiveComment");
  const accounts = useInstagramAccounts();
  return (
    <div className="space-y-3 md:col-span-2">
      <p className="text-muted-foreground text-xs">{t("help")}</p>
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        <AccountSelect id="trigger-ig-account" config={config} onChange={onChange} accounts={accounts} />
      </div>
      <IgKeywordEditor id="trigger-live-keywords" label={t("keywords")} help={t("keywordsHelp")}
        keywords={readStrings(config.keywords)} mode={mode(config.match_mode)}
        onChange={({ keywords, mode: match_mode }) => onChange({ ...config, keywords, match_mode })} />
      <p className={help}>{t("liveOnly")}</p>
      <ReplyDelayField id="trigger-live-reply-delay" config={config} onChange={onChange} />
      <MessageAccessNote />
    </div>
  );
}

/** What a ref link sets in the run (triggers.ts refTriggerMatch); the second only for a link that carries data (A06). */
const REF_LINK_VARIABLES = ["ig_ref", "ig_ref_data"] as const;

/** A ref link: the keys that start the flow, and the ig.me link for each on the chosen (or only) account. */
export function IgRefTriggerFields({ config, onChange }: Props) {
  const t = useTranslations("Flows.triggers.igRef");
  const refExtras = useOptionalFlowEditor()?.refExtras === true;
  const tb = useTranslations("Flows.builder");
  const accounts = useInstagramAccounts();
  const [draft, setDraft] = useState("");
  const refs = readStrings(config.refs);
  const full = refs.length >= IG_TRIGGER_LIMITS.refs;
  const chosen = typeof config.instagram_account_id === "string" ? config.instagram_account_id : null;
  const account = accounts.find((a) => a.id === chosen) ?? (accounts.length === 1 ? accounts[0] : null);
  const add = (text = draft) => {
    const next = addRefKeys(refs, text);
    if (next.length !== refs.length) onChange({ ...config, refs: next });
    setDraft("");
  };
  const copy = (link: string) => {
    // No clipboard outside a secure context: say so instead of doing nothing.
    if (!navigator.clipboard) { toast.error(t("copyFailed")); return; }
    void navigator.clipboard.writeText(link).then(() => toast.success(t("copied")), () => toast.error(t("copyFailed")));
  };
  return (
    <div className="space-y-3 md:col-span-2">
      <p className="text-muted-foreground text-xs">{t("help")}</p>
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        <AccountSelect id="trigger-ig-account" config={config} onChange={onChange} accounts={accounts} />
      </div>
      <div>
        <label htmlFor="trigger-ref-keys" className={label}>{t("keys")}</label>
        <div className="border-border bg-muted flex flex-wrap items-center gap-1.5 rounded-md border p-1.5">
          {refs.map((key) => (
            <span key={key} className="border-border bg-muted inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs">
              <span className="font-mono">{key}</span>
              <button type="button" className="-me-1 inline-flex size-5 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-foreground/10 hover:text-foreground focus-visible:outline-2 focus-visible:outline-primary" aria-label={tb("removeKeyword", { keyword: key })}
                onClick={() => onChange({ ...config, refs: refs.filter((k) => k !== key) })}>
                <X className="size-3" />
              </button>
            </span>
          ))}
          <input id="trigger-ref-keys" value={draft} disabled={full} maxLength={80}
            onChange={(e) => (e.target.value.endsWith(",") ? add(e.target.value) : setDraft(e.target.value))}
            onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); add(); } }}
            onBlur={() => add()}
            placeholder={refs.length ? "" : t("keysPlaceholder")}
            className="min-w-24 flex-1 bg-transparent px-1 font-mono text-sm outline-none" />
        </div>
        <p className={full ? "mt-1 text-[10px] text-amber-700 dark:text-amber-400" : help}>
          {full ? t("tooManyKeys", { max: IG_TRIGGER_LIMITS.refs }) : t("keysHelp", { max: IG_TRIGGER_LIMITS.refs })}
        </p>
      </div>
      {refs.length > 0 && (
        <div>
          <span className={label}>{t("links")}</span>
          {account?.username ? (
            <ul className="flex flex-col gap-1">
              {refs.map((key) => {
                const link = refLinkUrl(account.username ?? "", key);
                return link ? (
                  <li key={key} className={refExtras ? "flex flex-wrap items-center gap-2 text-xs" : "flex items-center gap-2 text-xs"}>
                    <code dir="ltr" className="bg-muted min-w-0 flex-1 truncate rounded px-2 py-1">{link}</code>
                    <button type="button" aria-label={t("copyLink", { key })} onClick={() => copy(link)}
                      className="text-muted-foreground hover:text-foreground rounded p-1">
                      <Copy className="size-3.5" />
                    </button>
                    {refExtras && <span className="flex basis-full flex-wrap gap-2"><RefQrButtons link={link} name={key} /></span>}
                  </li>
                ) : null;
              })}
            </ul>
          ) : (
            <p className="text-muted-foreground text-xs">{t("chooseAccountForLinks")}</p>
          )}
        </div>
      )}
      {refExtras && (
        <div>
          <span className={label}>{t("variables")}</span>
          <div className="flex flex-wrap gap-1.5" dir="ltr">
            {REF_LINK_VARIABLES.map((v) => <code key={v} className="border-border bg-muted rounded-full border px-2 py-0.5 text-xs">{`{{vars.${v}}}`}</code>)}
          </div>
          <p className={help}>{t("dataHelp", { example: IG_REF_DATA_EXAMPLE })}</p>
        </div>
      )}
      <MessageAccessNote />
    </div>
  );
}
