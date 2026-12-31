// What the phone app may show this member: one table from feature name to its checks, read by
// GET /api/account/mobile-config. A feature is true only when its server switch is on, the plan
// includes it, and the member's role and permissions allow it. A tool whose reads answer on every
// plan (campaigns, ads, the AI agent) stays true after a downgrade, so results and Cancel stay
// reachable; the app takes what may be created from GET /api/account/plan. The answer carries plain
// booleans: never a switch's name, a reason, a key or anything about another workspace.
// This only hides what would not work; every route keeps its own checks.

import { Prisma } from '@prisma/client';
import { canGenerateImages } from '@/lib/ai/ad-creative';
import { aiRewriteEnabled } from '@/lib/ai/assist/rewrite-flag';
import { aiDeploymentEnabled } from '@/lib/ai/gate';
import { aiMemberImagesEnabled } from '@/lib/ai/member-images-flag';
import { keyConfigured } from '@/lib/ai/runtime';
import { readAiSettings } from '@/lib/ai/settings';
import { voiceTranscriptsEnabled } from '@/lib/ai/transcribe/flag';
import type { AiKeyMode, AiProvider } from '@/lib/ai/types';
import { ipAllowlistEnabled } from '@/lib/auth/ip-allowlist-config';
import { areaRole, customPermission, type CustomRole } from '@/lib/auth/custom-roles';
import { effectivePermission, listRestrictions, restrictionKeys, type FeaturePermission } from '@/lib/auth/permissions';
import { hasMinRole, type AccountRole } from '@/lib/auth/roles';
import type { Area } from '@/lib/auth/route-areas';
import { getEntitlements } from '@/lib/billing/entitlements';
import type { Feature } from '@/lib/billing/entitlements-catalogue';
import { chatSourceTrackingEnabled } from '@/lib/chat-links/config';
import { contactBulkConsentEnabled } from '@/lib/contacts/bulk-consent-flag';
import { whatsappConsentSettingsEnabled } from '@/lib/contacts/consent-settings';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { inboxCollisionEnabled } from '@/lib/inbox/conversation-presence-shared';
import { hideMessagesEnabled } from '@/lib/inbox/hidden-message';
import { quickReplyMediaEnabled } from '@/lib/inbox/quick-reply-media-flag';
import { spamProtectionEnabled, whatsappBlockEnabled } from '@/lib/inbox/spam/config';
import { metaAdsManageEnabled, metaAdsStatus } from '@/lib/meta-ads/config';
import { handoffLive } from '@/lib/mobile/handoff';
import { phonePushEnabled } from '@/lib/notifications/phone-devices';
import { INTEGRATION_PROVIDERS, integrationNeeds } from '@/lib/mobile/handoff-integrations';
import { isDemoWorkspaceIn } from '@/lib/platform/demo';
import { khagaSupportEnabled } from '@/lib/support/enabled';

/** The workspace's AI setup, as far as the features below need it. */
interface AiFacts {
  /** Summaries, suggested replies or translation is turned on, and the AI has a key to run on. */
  assist: boolean;
  /** Polish is turned on, and the AI has a key to run on. */
  rewrite: boolean;
  /** The provider can make pictures (never on the platform's own key). */
  images: boolean;
}

interface Facts { accountId: string; ai: AiFacts; demo: boolean }

interface Rule {
  /** The lowest role that may open it. */
  role: AccountRole;
  /** The part of the workspace it belongs to: a custom role (v3.2-a) is judged by its level there. */
  area: Area | 'own';
  /** A second part that needs the same role. */
  also?: Area;
  /** Only for a feature that does nothing at all without it; not for one that can still be read. */
  plan?: Feature;
  permission?: FeaturePermission;
  /** The server switch and the workspace's own setup; absent = always on. */
  on?: (facts: Facts) => boolean;
}

const always = (role: AccountRole, area: Rule['area']): Rule => ({ role, area });
/** The phone app may send a client_request_id. The routes take one at any time; the switch waits until no older copy, which ignores it, runs. */
const keyed: Rule = { role: 'agent', area: 'chats', on: () => process.env.KEYED_SENDS_ENABLED === 'true' };
/** The server cannot do this yet. The change that adds it replaces the rule with the real checks. */
const notYet: Rule = { role: 'viewer', area: 'own', on: () => false };

const support: Rule = { role: 'viewer', area: 'own', on: ({ accountId }) => khagaSupportEnabled(accountId) };
const ads: Rule = { role: 'viewer', area: 'ads', on: () => metaAdsStatus().enabled };

const RULES = {
  // Contacts, inbox tools and the member's own pages.
  whatsapp_number: always('viewer', 'channels'),
  notifications: always('viewer', 'own'),
  saved_replies: always('viewer', 'chats'),
  labels: always('viewer', 'chats'),
  segments: always('viewer', 'contacts'),
  lists: always('viewer', 'contacts'),
  import_contacts: always('agent', 'contacts'),
  profile: always('viewer', 'own'),
  devices: always('viewer', 'own'),
  two_step: always('viewer', 'own'),
  needs_review: always('admin', 'chats'),
  // Campaigns, analytics and workspace settings.
  campaigns: always('viewer', 'campaigns'),
  templates: always('viewer', 'templates'),
  analytics: always('viewer', 'reports'),
  team: always('viewer', 'own'),
  tags: always('viewer', 'contacts'),
  attributes: always('viewer', 'contacts'),
  chat_settings: always('viewer', 'chats'),
  campaign_settings: always('admin', 'campaigns'),
  opt_ins: { role: 'viewer', area: 'contacts', on: () => whatsappConsentSettingsEnabled() },
  chat_links: { role: 'agent', area: 'chats', on: () => chatSourceTrackingEnabled() },
  plan_usage: always('viewer', 'own'),
  billing_details: { role: 'admin', area: 'billing', permission: 'settings.billing' },
  allowed_addresses: { role: 'owner', area: 'own', on: () => ipAllowlistEnabled() },
  // Automation, AI, ads, payments and help.
  automations: always('viewer', 'automation'),
  ai_agent: { role: 'viewer', area: 'ai', on: () => aiDeploymentEnabled() },
  assistant: support,
  support,
  feedback: support,
  create_image: { role: 'agent', area: 'chats', plan: 'ai_assistant', permission: 'ai.assist',
    on: ({ ai }) => aiMemberImagesEnabled() && ai.images },
  payments: always('agent', 'shop'),
  ads,
  ad_leads: ads,
  integrations: always('viewer', 'settings'),
  connect_number: always('admin', 'channels'),
  language: always('viewer', 'own'),
  // Parts of the inbox.
  spam: { role: 'viewer', area: 'chats', on: () => spamProtectionEnabled() },
  whatsapp_block: { role: 'agent', area: 'chats', on: () => whatsappBlockEnabled() },
  hide_message: { role: 'agent', area: 'chats', on: () => hideMessagesEnabled() },
  transcripts: { role: 'viewer', area: 'chats', on: () => voiceTranscriptsEnabled() },
  collision: { role: 'viewer', area: 'chats', on: () => inboxCollisionEnabled() },
  ai_rewrite: { role: 'agent', area: 'chats', plan: 'ai_assistant', permission: 'ai.assist', on: ({ ai }) => aiRewriteEnabled() && ai.rewrite },
  ai_assist: { role: 'agent', area: 'chats', plan: 'ai_assistant', permission: 'ai.assist', on: ({ ai }) => ai.assist },
  push: { role: 'viewer', area: 'own', on: () => phonePushEnabled() },
  // A client_request_id on POST /api/whatsapp/send and on POST /api/inbox/scheduled-replies: a repeat never makes a second one.
  keyed_sends: keyed,
  keyed_schedule: keyed,
  bulk_consent: { role: 'agent', area: 'contacts', on: () => contactBulkConsentEnabled() },
  // Reading it; writing it follows the same rules as the contact's other fields (agent and above).
  contact_source: always('viewer', 'contacts'),
  import_history: always('viewer', 'contacts'),
  quick_reply_media: { role: 'viewer', area: 'chats', on: () => quickReplyMediaEnabled() },
  display_name: notYet,
  usage_by_day: notYet,
  badge_apply: notYet,
  // The checks of POST /api/meta-ads/connect, which the hand-off page repeats.
  handoff_meta_ads: { role: 'admin', area: 'ads', plan: 'meta_ads', on: ({ demo }) => handoffLive('meta_ads') && !demo },
  // The checks of POST /api/whatsapp/embedded-signup; the plan's number limit is only known once a number is picked.
  handoff_whatsapp_signup: { role: 'admin', area: 'channels', on: ({ demo }) => handoffLive('whatsapp_signup') && !demo },
  // True when the member can connect at least one of them here. Which ones this server has, each one's own GET says.
  handoff_integration: INTEGRATION_PROVIDERS.map((provider): Rule =>
    ({ role: 'admin', ...integrationNeeds(provider), on: ({ demo }) => handoffLive('integration', provider) && !demo })),
  // Creating ads, with a clientRequestId so a repeated request never makes a second ad.
  ad_request_key: { role: 'admin', area: 'ads', plan: 'meta_ads', on: () => metaAdsManageEnabled() },
  support_actions: notYet,
  // Reported to a signed-in member only; the sign-in page reads GET /api/auth/app-options.
  sign_up: { role: 'viewer', area: 'own', on: () => process.env.TOKEN_SIGNUP_ENABLED === 'true' },
  google_sign_in: notYet,
} satisfies Record<string, Rule | Rule[]>;

export type MobileFeature = keyof typeof RULES;
export const MOBILE_FEATURES = Object.keys(RULES) as MobileFeature[];

export interface MobileConfig {
  /** The oldest app version still supported (x.y.z); '' = no minimum. */
  min_version: string;
  features: Record<MobileFeature, boolean>;
}

/** MOBILE_MIN_VERSION when it is exactly x.y.z; anything else means no minimum, so a typo locks nobody out. */
export function mobileMinVersion(env: Record<string, string | undefined> = process.env): string {
  const value = (env.MOBILE_MIN_VERSION ?? '').trim();
  return /^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(value) ? value : '';
}

async function aiFacts(tx: TenantTransaction, accountId: string): Promise<AiFacts> {
  // Whether a key is stored, never the key.
  const [row] = await tx.$queryRaw<{ provider: AiProvider; key_mode: AiKeyMode; is_active: boolean; has_key: boolean }[]>(Prisma.sql`
    SELECT provider, key_mode, is_active, (api_key IS NOT NULL AND api_key <> '') AS has_key
    FROM ai_configs WHERE account_id=${accountId}::uuid`);
  if (!row?.is_active || !(await keyConfigured(row))) return { assist: false, rewrite: false, images: false };
  const settings = await readAiSettings(tx, accountId);
  return {
    assist: settings.summaries_enabled || settings.suggestions_enabled || settings.translation_enabled,
    rewrite: settings.rewrite_enabled,
    images: canGenerateImages({ provider: row.provider, keyMode: row.key_mode }),
  };
}

/** The member comes from the live session, never from the request. */
export async function mobileConfig(member: { accountId: string; userId: string; role: AccountRole; customRole?: CustomRole }): Promise<MobileConfig> {
  const { accountId, customRole } = member;
  return withTenant(member, async (tx) => {
    const plan = (await getEntitlements(tx, accountId)).features;
    const restricted = restrictionKeys(await listRestrictions(tx, accountId));
    const facts: Facts = { accountId, ai: await aiFacts(tx, accountId), demo: await isDemoWorkspaceIn(tx, accountId) };
    const allowed = (rule: Rule) => {
      const role = areaRole(member, rule.area), also = rule.also ? areaRole(member, rule.also) : role;
      return !!role && hasMinRole(role, rule.role) && !!also && hasMinRole(also, rule.role)
        && (!rule.plan || plan[rule.plan])
        && (!rule.permission || (customRole ? customPermission(customRole, rule.permission, restricted)
          : effectivePermission(role, rule.permission, restricted)))
        && (!rule.on || rule.on(facts));
    };
    return {
      min_version: mobileMinVersion(),
      features: Object.fromEntries(MOBILE_FEATURES.map((name) => [name, ([RULES[name]].flat() as Rule[]).some(allowed)])) as MobileConfig['features'],
    };
  });
}
