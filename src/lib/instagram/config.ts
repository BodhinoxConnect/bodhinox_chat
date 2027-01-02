// Instagram (Phase 11) configuration gate. Two ways to run Instagram:
//   - Instagram API with Instagram Login (graph.instagram.com, Instagram User
//     token): INSTAGRAM_APP_ID, INSTAGRAM_APP_SECRET (instagramLoginConfig).
//   - Instagram API with Unified Login (graph.facebook.com, Business Integration
//     System User token, a Facebook Login for Business configuration on the Meta
//     app): META_APP_ID, META_APP_SECRET_PRIMARY or META_APP_SECRET,
//     INSTAGRAM_UNIFIED_CONFIG_ID (unifiedLoginConfig). Newer Meta apps can only
//     use this one.
// Everything that calls Instagram stays off until INSTAGRAM_ENABLED=true, the
// webhook verify token is set AND at least one of the two is configured
// (instagramConfig() / instagramAvailable()). While off: no Instagram call from a route or a job, no
// Instagram row written, and routes answer the fixed 503 instagram_not_enabled.
// The Human Agent tag has its own flag (default off) until Meta approves it.

type Env = Record<string, string | undefined>;

export interface InstagramConfig {
  /**
   * The OAuth client id: the Instagram app id under Instagram Login, else the
   * Meta app id (Unified Login only). The Instagram Login routes read
   * instagramLoginConfig() instead, never this.
   */
  appId: string;
  /** The matching app secret (Instagram app secret, else the Meta app secret). */
  appSecret: string;
  /**
   * Every secret a webhook signature may use, comma-separated: the Instagram app
   * secret(s), then META_APP_SECRET. Both are ours; the live check records which
   * one Meta signs Instagram Login deliveries with.
   */
  webhookSecrets: string;
  webhookVerifyToken: string;
  redirectUri: string;
  /** Meta approved the Human Agent feature (staff replies up to 7 days). */
  humanAgentEnabled: boolean;
  /**
   * The Click-to-Direct 7-day window applies (Stage 3). Off until a live
   * account confirms Meta's rule (INSTAGRAM_CTD_WINDOW_ENABLED=true).
   */
  ctdWindowEnabled: boolean;
  /**
   * The Share-to-Story trigger is live (Stage 4). Off until a live capture
   * shows Meta delivers the event to Instagram Login apps
   * (INSTAGRAM_SHARE_TO_STORY_ENABLED=true).
   */
  shareToStoryEnabled: boolean;
  /** Instagram API with Instagram Login is configured (its connect route may run). */
  instagramLogin: boolean;
  /** Instagram API with Unified Login, or null when it is not configured. */
  unified: UnifiedLoginConfig | null;
}

/**
 * Instagram API with Unified Login: a Facebook Login for Business configuration
 * on the Meta app (META_APP_ID). The code exchange gives a Business Integration
 * System User token for the client's business.
 */
export interface UnifiedLoginConfig {
  /** The Meta app id (OAuth client_id). */
  appId: string;
  /** META_APP_SECRET_PRIMARY, else the first META_APP_SECRET value. */
  appSecret: string;
  /** INSTAGRAM_UNIFIED_CONFIG_ID: the configuration that shares Instagram accounts only. */
  configId: string;
  /**
   * INSTAGRAM_UNIFIED_PAGE_CONFIG_ID: Meta's workaround configuration that also
   * shares the linked Facebook Page (DM webhooks may not arrive for an account
   * linked to a Page unless the Page is shared too). Null when not set.
   */
  pageConfigId: string | null;
  redirectUri: string;
}

export type InstagramDisabledReason = 'flag_off' | 'not_configured';

export type InstagramStatus =
  | {
    enabled: true; appId: string; humanAgentEnabled: boolean; shareToStoryEnabled: boolean; pageLoginAvailable: boolean;
    /** Instagram Login connect is available. */
    instagramLoginAvailable: boolean;
    /** Unified Login connect is available. */
    unifiedAvailable: boolean;
    /** The Unified Login Page workaround configuration is set. */
    unifiedPageAvailable: boolean;
    /** Comments can be moderated by hand (igp-d); absent while the switch is off. */
    commentModerationEnabled?: true;
    /** Each account has automation settings (igp-a); absent while the switch is off. */
    threadReplySettingsEnabled?: true;
    /** Each account has its owner's sending limits (igp-b); absent while the switch is off. */
    ownerLimitsEnabled?: true;
    /** A comment trigger can keep its public reply for a refused DM (igp-c); absent while the switch is off. */
    backupPublicReplyEnabled?: true;
    /** igp-e: comments can be hidden automatically, per account. */
    commentAutoHideEnabled?: true;
    /** v2.4-h: Instagram › Insights › Account. */
    accountInsightsEnabled?: true;
    /** A06 (112): Instagram › Home shows invites to be co-author of a post; absent while the switch is off. */
    collabInvitesEnabled?: true;
    /** v2.4-c: a comment trigger can listen to comments on any of the account's ads; absent while the switch is off. */
    adCommentsEnabled?: true;
    /** v2.4-d: a comment trigger can wait for a post with a caption code; absent while the switch is off. */
    captionCodeEnabled?: true;
    /** Backlog 254 and 270: opener card and skip, a post by its link, the line for the next posts; absent while the switch is off. */
    commentSellingEnabled?: true;
    /** v2.4-b: the "shares a post or reel in a DM" flow trigger may start; absent while the switch is off. */
    sharedPostTriggerEnabled?: true;
    /** v3.3-c: several shared accounts can be connected in one go; absent while the switch is off. */
    multiConnectEnabled?: true;
    /** v3.3-a: the new comment keyword matching (whole word, starts with, one typing mistake, a second list, suggestions); absent while the switch is off. */
    commentMatchV2Enabled?: true;
    /** v3.3-a: public reply wordings in turn, up to 5, with the commenter's @username, and the account minimum; absent while the switch is off. */
    publicReplyV2Enabled?: true;
    /** v3.3-b: a default reply every N days and one that skips story replies; absent while the switch is off. */
    defaultReplyV2Enabled?: true;
    /** v3.3-b: "Ask to follow" remembers followers and lets people pass after N tries; absent while the switch is off. */
    followGateV2Enabled?: true;
  }
  | { enabled: false; reason: InstagramDisabledReason };

/**
 * Optional Facebook Page / Business Login (Stage 4): a second way to connect an
 * Instagram account, for agencies, ads and the Conversions API. It uses the
 * Facebook app (META_APP_ID / META_APP_SECRET), not the Instagram app, and
 * stays off until INSTAGRAM_PAGE_LOGIN_ENABLED=true.
 */
export interface PageLoginConfig {
  /** The Facebook app id (OAuth client_id). */
  appId: string;
  appSecret: string;
  redirectUri: string;
}

/** Permissions the Page login asks for: list Pages, message through a Page, read the linked Instagram account. */
export const PAGE_LOGIN_SCOPES = [
  'pages_show_list', 'pages_messaging', 'pages_manage_metadata',
  'instagram_basic', 'instagram_manage_messages', 'instagram_manage_comments',
] as const;

export const BASIC_SCOPE = 'instagram_business_basic';
export const MESSAGES_SCOPE = 'instagram_business_manage_messages';
export const COMMENTS_SCOPE = 'instagram_business_manage_comments';
/** v3.3-d: publishing posts. The Facebook and Unified logins call it instagram_content_publish and are recorded as this one. */
export const PUBLISH_SCOPE = 'instagram_business_content_publish';

/** The permissions each feature needs from the Instagram Login grant. */
export const REQUIRED_SCOPES = {
  dm: [BASIC_SCOPE, MESSAGES_SCOPE],
  comments: [BASIC_SCOPE, COMMENTS_SCOPE],
  publish: [BASIC_SCOPE, PUBLISH_SCOPE],
} as const;
export type InstagramFeature = keyof typeof REQUIRED_SCOPES;

const trimmed = (value: string | undefined): string | null => {
  const v = value?.trim();
  return v ? v : null;
};

const secretList = (value: string | undefined): string[] =>
  (value ?? '').split(',').map((s) => s.trim()).filter(Boolean);

export function instagramEnabled(env: Env = process.env): boolean {
  return env.INSTAGRAM_ENABLED?.trim() === 'true';
}

/**
 * Stage 5: scheduled (`time_based`) automations on Instagram. Off by default:
 * each scheduled send must re-check the 24-hour window and a closed window is
 * dropped and logged (`window_closed`), so the trigger stays hidden and refused
 * until INSTAGRAM_SCHEDULED_AUTOMATIONS_ENABLED=true (and INSTAGRAM_ENABLED).
 */
export function instagramScheduledAutomationsEnabled(env: Env = process.env): boolean {
  return instagramEnabled(env) && env.INSTAGRAM_SCHEDULED_AUTOMATIONS_ENABLED?.trim() === 'true';
}

/**
 * igp-d: moderating comments by hand (reply, hide, delete, turn comments off) from Instagram › Comments. Off by
 * default: the routes answer 503, the Moderate view is hidden and a queued action ends as failed without a Meta call,
 * until INSTAGRAM_COMMENT_MODERATION_ENABLED=true (and INSTAGRAM_ENABLED).
 */
export function instagramCommentModerationEnabled(env: Env = process.env): boolean {
  return instagramEnabled(env) && env.INSTAGRAM_COMMENT_MODERATION_ENABLED?.trim() === 'true';
}

/**
 * igp-a: ignoring replies under comments, per account (instagram_accounts.ignore_thread_replies, on by default). Off by
 * default: replies under comments start flows, rules and AI drafts like any comment, the username check for the
 * account's own comments does not run, the settings route answers 503 and its card is hidden, until
 * INSTAGRAM_IGNORE_THREAD_REPLIES_ENABLED=true (and INSTAGRAM_ENABLED). Set it on web and worker.
 */
export function instagramIgnoreThreadRepliesEnabled(env: Env = process.env): boolean {
  return instagramEnabled(env) && env.INSTAGRAM_IGNORE_THREAD_REPLIES_ENABLED?.trim() === 'true';
}

/**
 * igp-b: sending limits an admin sets per account (comment DMs per hour; public replies per hour, per post, and to 1 in
 * N comments). Off by default: stored limits are ignored (only the app's 700 DMs an hour guard applies), the settings
 * route refuses them and the card hides them, until INSTAGRAM_OWNER_LIMITS_ENABLED=true (and INSTAGRAM_ENABLED). Set it
 * on web and worker.
 */
export function instagramOwnerLimitsEnabled(env: Env = process.env): boolean {
  return instagramEnabled(env) && env.INSTAGRAM_OWNER_LIMITS_ENABLED?.trim() === 'true';
}

/**
 * Backlog 262 and 267: automated sends of an Instagram account wait while Instagram limits it, bursts are spaced out, and the
 * team is told (send-limits.ts). Off by default: every send goes at once, as before.
 */
export function instagramLimitProtectionEnabled(env: Env = process.env): boolean {
  return instagramEnabled(env) && env.INSTAGRAM_LIMIT_PROTECTION_ENABLED?.trim() === 'true';
}

/**
 * igp-c: a comment trigger set to "Only if Instagram refuses the DM" (public_reply_when 'dm_refused') posts one of its
 * public replies when Meta refuses the private reply. Off by default: no send reports 'refused', the choice is hidden in
 * the flow builder and a trigger already set to it posts no public reply at all, until
 * INSTAGRAM_BACKUP_PUBLIC_REPLY_ENABLED=true (and INSTAGRAM_ENABLED). Set it on web and worker.
 */
export function instagramBackupPublicReplyEnabled(env: Env = process.env): boolean {
  return instagramEnabled(env) && env.INSTAGRAM_BACKUP_PUBLIC_REPLY_ENABLED?.trim() === 'true';
}

/**
 * A DM the customer unsends is cleared from the inbox and marked deleted (message-unsend.ts), which cannot be undone.
 * Off by default (web and worker): it is only counted as unsupported, until INSTAGRAM_MESSAGE_UNSEND_ENABLED=true.
 */
export function instagramMessageUnsendEnabled(env: Env = process.env): boolean {
  return instagramEnabled(env) && env.INSTAGRAM_MESSAGE_UNSEND_ENABLED?.trim() === 'true';
}

/**
 * A04 249: a DM the customer edits shows its new text and "Edited" (inbox/message-edit.ts), and accounts are subscribed to
 * Meta's message_edit field. Off by default (web first, then worker: web sets the fields of an account it connects): an edit is only counted as unsupported and the
 * subscription is as before, until INSTAGRAM_MESSAGE_EDIT_ENABLED=true.
 */
export function instagramMessageEditEnabled(env: Env = process.env): boolean {
  return instagramEnabled(env) && env.INSTAGRAM_MESSAGE_EDIT_ENABLED === 'true';
}

/**
 * A06 100: a tap on a ref link by somebody who already has a chat starts the link's flow (flows/ref-start.ts), and accounts are
 * subscribed to Meta's messaging_referral field, which must be ticked in the Meta app first. Off by default (web first, then
 * worker, like INSTAGRAM_MESSAGE_EDIT_ENABLED): the subscription is as before, such a notice only saves the key, queued starts
 * end and only messages count for the 24 hours, until INSTAGRAM_REF_RETURNING_ENABLED=true.
 */
export function instagramRefReturningEnabled(env: Env = process.env): boolean {
  return instagramEnabled(env) && env.INSTAGRAM_REF_RETURNING_ENABLED === 'true';
}

/**
 * Backlog 254 and 270: a picture card as opening message and skipping it in an open chat; choosing a post by its link and
 * several automations in line for the next posts. Off by default (web and worker): settings already saved do nothing and the
 * editors hide them, until IG_COMMENT_SELLING_ENABLED=true (and INSTAGRAM_ENABLED). Set it on the worker first, then on web.
 */
export function igCommentSellingEnabled(env: Env = process.env): boolean {
  return instagramEnabled(env) && env.IG_COMMENT_SELLING_ENABLED?.trim() === 'true';
}

/**
 * v2.4-d: a comment trigger can wait for the first new post whose caption has its code (#bx....). Off by default (web
 * and worker): codes never bind or match, the poll job does nothing and the editor hides the choice, until
 * IG_CAPTION_CODE_ENABLED=true (and INSTAGRAM_ENABLED). Existing bindings are kept and work again when it is turned on.
 */
export function igCaptionCodeEnabled(env: Env = process.env): boolean {
  return instagramEnabled(env) && env.IG_CAPTION_CODE_ENABLED?.trim() === 'true';
}

/**
 * igp-e: hiding comments automatically, per account (a link, a blocked word, AI spam; every rule off by default). Off by
 * default: no comment is checked, a queued automatic hide ends as failed without a Meta call, the settings route refuses
 * the rules and the card hides them, until INSTAGRAM_COMMENT_AUTO_HIDE_ENABLED=true (with INSTAGRAM_ENABLED and
 * INSTAGRAM_COMMENT_MODERATION_ENABLED, whose job and Moderate view it uses). Set it on web and worker.
 */
export function instagramCommentAutoHideEnabled(env: Env = process.env): boolean {
  return instagramCommentModerationEnabled(env) && env.INSTAGRAM_COMMENT_AUTO_HIDE_ENABLED?.trim() === 'true';
}

/**
 * v2.4-a: "Run on recent comments", an active ig_comment automation run again on the last 7 days of a post's comments
 * (comment-catchup.ts). Off by default: the routes answer 503, the menu item is hidden and a queued run ends cancelled
 * without recording anything, until IG_COMMENT_CATCHUP_ENABLED=true (with INSTAGRAM_ENABLED). Set it on web and worker.
 */
export function igCommentCatchupEnabled(env: Env = process.env): boolean {
  return instagramEnabled(env) && env.IG_COMMENT_CATCHUP_ENABLED?.trim() === 'true';
}

/**
 * v2.4-c: an ig_comment trigger may listen to "any of my ads", matched by the ad id Meta puts in the comment webhook
 * (no Meta Ads API use, so META_ADS_ENABLED is not needed). Needs IG_AD_COMMENTS_ENABLED=true exactly, with
 * INSTAGRAM_ENABLED; set it on web and worker. While it is off an "any ad" trigger starts nothing (it never falls back
 * to "any post"), and the ad id is still stored on every comment event.
 */
export function igAdCommentsEnabled(env: Env = process.env): boolean {
  return instagramEnabled(env) && env.IG_AD_COMMENTS_ENABLED?.trim() === 'true';
}

/** v2.4-h: the insights permission the Instagram Login asks for while IG_INSIGHTS_ENABLED is on. */
export const INSIGHTS_SCOPE = 'instagram_business_manage_insights';
/** v2.4-h: the insights permissions the Facebook Page login asks for while IG_INSIGHTS_ENABLED is on. */
export const PAGE_INSIGHTS_SCOPES = ['instagram_manage_insights', 'pages_read_engagement'] as const;

/**
 * v2.4-h: account and audience insights (followers, reach, audience; read-only, a daily job). Off by default: the
 * Account tab is hidden, the route answers 503, no job is queued, a queued job ends without a Meta call and the login
 * URLs ask for exactly the permissions they did before, until IG_INSIGHTS_ENABLED=true (with INSTAGRAM_ENABLED).
 * Set it on web and worker.
 */
export function instagramInsightsEnabled(env: Env = process.env): boolean {
  return instagramEnabled(env) && env.IG_INSIGHTS_ENABLED?.trim() === 'true';
}

/**
 * A06 (112): the card with invites to be co-author of a post on Instagram > Home. Off by default: the card is gone and
 * its route answers 404, until INSTAGRAM_COLLAB_INVITES_ENABLED=true (with INSTAGRAM_ENABLED). Web only.
 */
export function instagramCollabInvitesEnabled(env: Env = process.env): boolean {
  return instagramEnabled(env) && env.INSTAGRAM_COLLAB_INVITES_ENABLED === 'true';
}

/**
 * The customer's Instagram profile photo in the inbox (profile-photo.ts). Off by default: profile_pic is never asked for,
 * no photo is saved and no refresh is queued (a queued one ends without a Meta call), until
 * INSTAGRAM_PROFILE_PHOTOS_ENABLED=true (with INSTAGRAM_ENABLED). Photos already saved stay until their links expire.
 * The worker does the work; set it on web and worker like the other switches.
 */
export function instagramProfilePhotosEnabled(env: Env = process.env): boolean {
  return instagramEnabled(env) && env.INSTAGRAM_PROFILE_PHOTOS_ENABLED?.trim() === 'true';
}

/**
 * v3.3-c: after a Unified Login that shared several accounts, the admin ticks the ones to connect and connects them in one
 * request. Off by default (web only, no worker part): the picker connects one account, as before, and a body with
 * instagramUserIds is refused, until IG_MULTI_CONNECT_ENABLED=true (with INSTAGRAM_ENABLED).
 */
export function igMultiConnectEnabled(env: Env = process.env): boolean {
  return instagramEnabled(env) && env.IG_MULTI_CONNECT_ENABLED?.trim() === 'true';
}

/** v3.3-d: the publishing permissions the Facebook Page login asks for where igPublishingEnabled(accountId); Meta wants both. */
export const PAGE_PUBLISH_SCOPES = ['instagram_content_publish', 'pages_read_engagement'] as const;

/**
 * v3.3-d: creating and scheduling Instagram posts, reels and stories. Off by default: the routes answer 503, nothing is
 * published and the login links ask for exactly the permissions they did before, until IG_PUBLISHING_ENABLED=true (with
 * INSTAGRAM_ENABLED). Set it on the worker first, then on web. Turned off later: waiting posts stay, nothing new is published.
 * Only for a request before its session is read: whether a workspace may post is igPublishingEnabled(accountId).
 */
export function igPublishingSwitchOn(env: Env = process.env): boolean {
  return instagramEnabled(env) && env.IG_PUBLISHING_ENABLED?.trim() === 'true';
}

const WORKSPACE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * IG_PUBLISHING_ACCOUNTS (optional, comma-separated workspace ids; the same on web and worker): the only workspaces that may post
 * while it is tried out. Null (empty or not set): every workspace, as with KHAGA_SUPPORT_ACCOUNTS. A value without one valid id
 * allows nobody, so a slip never opens posting for all.
 */
export function igPublishingAccounts(env: Env = process.env): string[] | null {
  const value = env.IG_PUBLISHING_ACCOUNTS?.trim().toLowerCase();
  if (!value) return null;
  return [...new Set(value.split(',').map((id) => id.trim()).filter((id) => WORKSPACE_ID.test(id)))];
}

/** Whether this workspace may post. One that is not listed sees and does what it would with the switch off. */
export function igPublishingEnabled(accountId: string, env: Env = process.env): boolean {
  if (!igPublishingSwitchOn(env)) return false;
  const listed = igPublishingAccounts(env);
  return !listed || listed.includes(accountId.toLowerCase());
}

/**
 * v3.3-e: whether the posts that waiting comment triggers were linked to (instagram_caption_code_bindings) are read: by the caption
 * codes of v2.4-d, or because this workspace may post and attach an auto DM to a post. The caption poll keeps its own switch.
 */
export function igPostBindingsEnabled(accountId: string, env: Env = process.env): boolean {
  return igCaptionCodeEnabled(env) || igPublishingEnabled(accountId, env);
}

/**
 * v3.3-a: comment keywords can match a whole word or the start of the comment, forgive one typing mistake and need a word
 * from a second list; admins get keyword suggestions. Off by default (web and worker): a trigger that uses any of these
 * starts nothing (never a wider match) and cannot be published, and the suggestions route answers 503, until
 * IG_COMMENT_MATCH_V2_ENABLED=true (with INSTAGRAM_ENABLED).
 */
export function igCommentMatchV2Enabled(env: Env = process.env): boolean {
  return instagramEnabled(env) && env.IG_COMMENT_MATCH_V2_ENABLED?.trim() === 'true';
}

/**
 * v3.3-a: an automation's public reply wordings (up to 5) take turns per Instagram account and may hold {{username}}; an
 * admin may set the fewest wordings per account. Off by default (web and worker): one of up to 3 wordings is picked by the
 * comment id, as before, a wording with {{username}} is skipped and the minimum is not checked, until
 * IG_PUBLIC_REPLY_V2_ENABLED=true (with INSTAGRAM_ENABLED). One public reply per comment either way.
 */
export function igPublicReplyV2Enabled(env: Env = process.env): boolean {
  return instagramEnabled(env) && env.IG_PUBLIC_REPLY_V2_ENABLED?.trim() === 'true';
}

/**
 * v3.3-b: a default reply can answer a person once every 1 to 90 days, and stay quiet when they reply to a story. Off by
 * default (web and worker): a stored number of days acts as once per 24 hours and story replies are answered, as before,
 * until IG_DEFAULT_REPLY_V2_ENABLED=true (with INSTAGRAM_ENABLED). The number of days also works on WhatsApp and Messenger.
 */
export function igDefaultReplyV2Enabled(env: Env = process.env): boolean {
  return instagramEnabled(env) && env.IG_DEFAULT_REPLY_V2_ENABLED?.trim() === 'true';
}

/**
 * v3.3-b: "Ask to follow" can remember for 30 days that a person follows, and send the link anyway after 1 to 5 tries. Off by
 * default (web and worker): Instagram is asked every time and nobody passes without following, as before, until
 * IG_FOLLOW_GATE_V2_ENABLED=true (with INSTAGRAM_ENABLED).
 */
export function igFollowGateV2Enabled(env: Env = process.env): boolean {
  return instagramEnabled(env) && env.IG_FOLLOW_GATE_V2_ENABLED?.trim() === 'true';
}

const CONFIG_ID = /^\d{1,32}$/;

/** The Meta app secret for code exchanges: META_APP_SECRET_PRIMARY, else the first META_APP_SECRET value. */
export function metaAppSecret(env: Env = process.env): string | null {
  return trimmed(env.META_APP_SECRET_PRIMARY) ?? secretList(env.META_APP_SECRET)[0] ?? null;
}

/**
 * Unified Login, or null unless the flag is on, the webhook verify token is set,
 * and the Meta app id, a Meta app secret and INSTAGRAM_UNIFIED_CONFIG_ID are set.
 * A configuration id that is not numeric or a redirect URI that is not http(s)
 * is refused.
 */
export function unifiedLoginConfig(env: Env = process.env): UnifiedLoginConfig | null {
  if (!instagramEnabled(env) || !trimmed(env.INSTAGRAM_WEBHOOK_VERIFY_TOKEN)) return null;
  const appId = trimmed(env.META_APP_ID);
  const appSecret = metaAppSecret(env);
  const configId = trimmed(env.INSTAGRAM_UNIFIED_CONFIG_ID);
  if (!appId || !/^\d{1,32}$/.test(appId) || !appSecret || !configId || !CONFIG_ID.test(configId)) return null;
  const pageConfig = trimmed(env.INSTAGRAM_UNIFIED_PAGE_CONFIG_ID);
  const pageConfigId = pageConfig && CONFIG_ID.test(pageConfig) ? pageConfig : null;
  const appUrl = trimmed(env.APP_URL);
  const redirectUri = trimmed(env.INSTAGRAM_UNIFIED_REDIRECT_URI)
    ?? (appUrl ? `${appUrl.replace(/\/+$/, '')}/api/instagram/unified/callback` : null);
  if (!redirectUri || !/^https?:\/\//.test(redirectUri)) return null;
  return { appId, appSecret, configId, pageConfigId, redirectUri };
}

const flags = (env: Env) => ({
  humanAgentEnabled: env.INSTAGRAM_HUMAN_AGENT_ENABLED?.trim() === 'true',
  ctdWindowEnabled: env.INSTAGRAM_CTD_WINDOW_ENABLED?.trim() === 'true',
  shareToStoryEnabled: env.INSTAGRAM_SHARE_TO_STORY_ENABLED?.trim() === 'true',
});

/** Every secret a webhook signature may use: Instagram app secret(s), then the Meta app secret(s). */
function allWebhookSecrets(env: Env): string {
  return [...new Set([...secretList(env.INSTAGRAM_APP_SECRET), ...secretList(env.META_APP_SECRET),
    ...secretList(env.META_APP_SECRET_PRIMARY)])].join(',');
}

/**
 * The runtime gate every Instagram route, job and webhook uses: the Instagram
 * Login config when that is set, else a config built from Unified Login; null
 * when neither is configured (or the flag is off).
 */
export function instagramConfig(env: Env = process.env): InstagramConfig | null {
  const login = instagramLoginConfig(env);
  const unified = unifiedLoginConfig(env);
  if (login) return { ...login, webhookSecrets: allWebhookSecrets(env), unified };
  if (!unified) return null;
  return {
    appId: unified.appId, appSecret: unified.appSecret, redirectUri: unified.redirectUri,
    webhookSecrets: allWebhookSecrets(env), webhookVerifyToken: trimmed(env.INSTAGRAM_WEBHOOK_VERIFY_TOKEN)!,
    ...flags(env), instagramLogin: false, unified,
  };
}

/** Instagram may run: Instagram Login or Unified Login is configured. */
export function instagramAvailable(env: Env = process.env): boolean {
  return instagramConfig(env) !== null;
}

/**
 * Instagram API with Instagram Login only (its connect and callback routes), or
 * null unless the flag is on and the Instagram app id, secret, webhook verify
 * token and a http(s) redirect URI are set.
 */
export function instagramLoginConfig(env: Env = process.env): InstagramConfig | null {
  if (!instagramEnabled(env)) return null;
  const appId = trimmed(env.INSTAGRAM_APP_ID);
  const secrets = secretList(env.INSTAGRAM_APP_SECRET);
  const webhookVerifyToken = trimmed(env.INSTAGRAM_WEBHOOK_VERIFY_TOKEN);
  if (!appId || !/^\d{1,32}$/.test(appId) || secrets.length === 0 || !webhookVerifyToken) return null;
  const appUrl = trimmed(env.APP_URL);
  const redirectUri = trimmed(env.INSTAGRAM_REDIRECT_URI) ?? (appUrl ? `${appUrl.replace(/\/+$/, '')}/api/instagram/callback` : null);
  if (!redirectUri || !/^https?:\/\//.test(redirectUri)) return null;
  return {
    appId,
    appSecret: secrets[0],
    webhookSecrets: [...secrets, ...secretList(env.META_APP_SECRET)].join(','),
    webhookVerifyToken,
    redirectUri,
    ...flags(env),
    instagramLogin: true,
    unified: null,
  };
}

/**
 * The Page login config, or null unless Instagram itself is configured, the
 * flag is on, and the Facebook app id and secret are set. A redirect URI that is
 * not http(s) is refused.
 */
export function pageLoginConfig(env: Env = process.env): PageLoginConfig | null {
  if (!instagramLoginConfig(env) || env.INSTAGRAM_PAGE_LOGIN_ENABLED?.trim() !== 'true') return null;
  const appId = trimmed(env.META_APP_ID) ?? trimmed(env.NEXT_PUBLIC_META_APP_ID);
  const appSecret = trimmed(env.META_APP_SECRET);
  if (!appId || !/^\d{1,32}$/.test(appId) || !appSecret) return null;
  const appUrl = trimmed(env.APP_URL);
  const redirectUri = trimmed(env.INSTAGRAM_PAGE_LOGIN_REDIRECT_URI)
    ?? (appUrl ? `${appUrl.replace(/\/+$/, '')}/api/instagram/page-login/callback` : null);
  if (!redirectUri || !/^https?:\/\//.test(redirectUri)) return null;
  return { appId, appSecret, redirectUri };
}

/** What the browser may know: never a secret or the verify token. publishingEnabled depends on the workspace: the status route adds it. */
export function instagramStatus(env: Env = process.env): InstagramStatus {
  if (!instagramEnabled(env)) return { enabled: false, reason: 'flag_off' };
  const config = instagramConfig(env);
  if (!config) return { enabled: false, reason: 'not_configured' };
  return {
    enabled: true, appId: config.appId, humanAgentEnabled: config.humanAgentEnabled,
    shareToStoryEnabled: config.shareToStoryEnabled, pageLoginAvailable: pageLoginConfig(env) !== null,
    instagramLoginAvailable: config.instagramLogin, unifiedAvailable: config.unified !== null,
    unifiedPageAvailable: config.unified?.pageConfigId != null,
    ...(instagramCommentModerationEnabled(env) ? { commentModerationEnabled: true as const } : {}),
    ...(instagramIgnoreThreadRepliesEnabled(env) ? { threadReplySettingsEnabled: true as const } : {}),
    ...(instagramOwnerLimitsEnabled(env) ? { ownerLimitsEnabled: true as const } : {}),
    ...(instagramBackupPublicReplyEnabled(env) ? { backupPublicReplyEnabled: true as const } : {}),
    ...(instagramCommentAutoHideEnabled(env) ? { commentAutoHideEnabled: true as const } : {}),
    ...(instagramInsightsEnabled(env) ? { accountInsightsEnabled: true as const } : {}),
    ...(instagramCollabInvitesEnabled(env) ? { collabInvitesEnabled: true as const } : {}),
    ...(igAdCommentsEnabled(env) ? { adCommentsEnabled: true as const } : {}),
    ...(igCaptionCodeEnabled(env) ? { captionCodeEnabled: true as const } : {}),
    ...(igCommentSellingEnabled(env) ? { commentSellingEnabled: true as const } : {}),
    ...(instagramSharedPostTriggerEnabled(env) ? { sharedPostTriggerEnabled: true as const } : {}),
    ...(igMultiConnectEnabled(env) ? { multiConnectEnabled: true as const } : {}),
    ...(igCommentMatchV2Enabled(env) ? { commentMatchV2Enabled: true as const } : {}),
    ...(igPublicReplyV2Enabled(env) ? { publicReplyV2Enabled: true as const } : {}),
    ...(igDefaultReplyV2Enabled(env) ? { defaultReplyV2Enabled: true as const } : {}),
    ...(igFollowGateV2Enabled(env) ? { followGateV2Enabled: true as const } : {}),
  };
}

/** The scopes a feature needs that the grant lacks (empty when the feature may run). */
export function missingScopes(granted: readonly string[], feature: InstagramFeature): string[] {
  const have = new Set(granted);
  return REQUIRED_SCOPES[feature].filter((scope) => !have.has(scope));
}

/**
 * v2.4-b: flows with the ig_shared_post trigger ("someone shares a post or reel with you in a DM") may
 * start. Off unless Instagram is on and IG_SHARE_TRIGGER_ENABLED is exactly 'true'. Set on web (the
 * editor reads it through /api/instagram/status) and worker (inbound jobs start the runs). Meta's
 * ig_post / ig_reel payloads are not yet confirmed on a live account, so it stays off until captured.
 */
export function instagramSharedPostTriggerEnabled(env: Env = process.env): boolean {
  return instagramEnabled(env) && env.IG_SHARE_TRIGGER_ENABLED?.trim() === 'true';
}
