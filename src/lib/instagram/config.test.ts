import { describe, expect, it } from 'vitest';
import {
  igAdCommentsEnabled, igCaptionCodeEnabled, igCommentSellingEnabled, igPostBindingsEnabled, igMultiConnectEnabled, igCommentCatchupEnabled, igCommentMatchV2Enabled, igDefaultReplyV2Enabled, igFollowGateV2Enabled, igPublicReplyV2Enabled, instagramAvailable, instagramBackupPublicReplyEnabled, instagramCollabInvitesEnabled, instagramCommentAutoHideEnabled, instagramCommentModerationEnabled, instagramConfig, instagramEnabled, instagramIgnoreThreadRepliesEnabled, instagramInsightsEnabled, instagramLoginConfig, instagramLimitProtectionEnabled, instagramOwnerLimitsEnabled, instagramProfilePhotosEnabled, instagramScheduledAutomationsEnabled, instagramSharedPostTriggerEnabled, instagramStatus, missingScopes, pageLoginConfig, unifiedLoginConfig, igPublishingEnabled, igPublishingSwitchOn,
} from './config';

const FULL = {
  INSTAGRAM_ENABLED: 'true',
  INSTAGRAM_APP_ID: '1234567890',
  INSTAGRAM_APP_SECRET: 'test-only-ig-secret, test-only-ig-old',
  INSTAGRAM_WEBHOOK_VERIFY_TOKEN: 'test-only-verify',
  META_APP_SECRET: 'test-only-meta-secret',
  APP_URL: 'https://app.example.test/',
};

const WS_A = 'aaaaaaaa-1111-4111-8111-111111111111', WS_B = 'bbbbbbbb-2222-4222-8222-222222222222';

describe('instagram config gate', () => {
  it('is off by default and with any flag value but exactly "true"', () => {
    expect(instagramEnabled({})).toBe(false);
    expect(instagramConfig({})).toBeNull();
    expect(instagramStatus({})).toEqual({ enabled: false, reason: 'flag_off' });
    expect(instagramStatus({ ...FULL, INSTAGRAM_ENABLED: 'TRUE' })).toEqual({ enabled: false, reason: 'flag_off' });
    expect(instagramStatus({ ...FULL, INSTAGRAM_ENABLED: '1' })).toEqual({ enabled: false, reason: 'flag_off' });
  });

  it.each(['INSTAGRAM_APP_ID', 'INSTAGRAM_APP_SECRET', 'INSTAGRAM_WEBHOOK_VERIFY_TOKEN', 'APP_URL'])(
    'reports not_configured when %s is missing', (key) => {
      const env = { ...FULL, [key]: '' };
      expect(instagramConfig(env)).toBeNull();
      expect(instagramStatus(env)).toEqual({ enabled: false, reason: 'not_configured' });
    });

  it('refuses a non-numeric app id', () => {
    expect(instagramConfig({ ...FULL, INSTAGRAM_APP_ID: 'abc' })).toBeNull();
  });

  it('builds the redirect URI and the webhook secret list (Instagram secrets, then META_APP_SECRET)', () => {
    const config = instagramConfig(FULL)!;
    expect(config.appSecret).toBe('test-only-ig-secret');
    expect(config.webhookSecrets).toBe('test-only-ig-secret,test-only-ig-old,test-only-meta-secret');
    expect(config.redirectUri).toBe('https://app.example.test/api/instagram/callback');
    expect(config.humanAgentEnabled).toBe(false);
    expect(instagramConfig({ ...FULL, INSTAGRAM_REDIRECT_URI: 'https://other.example.test/cb' })!.redirectUri)
      .toBe('https://other.example.test/cb');
    expect(instagramConfig({ ...FULL, INSTAGRAM_HUMAN_AGENT_ENABLED: 'true' })!.humanAgentEnabled).toBe(true);
  });

  it('never exposes a secret or the verify token in the status', () => {
    const status = instagramStatus(FULL);
    expect(status).toEqual({
      enabled: true, appId: '1234567890', humanAgentEnabled: false, shareToStoryEnabled: false, pageLoginAvailable: false,
      instagramLoginAvailable: true, unifiedAvailable: false, unifiedPageAvailable: false,
    });
    const text = JSON.stringify(status);
    for (const secret of ['test-only-ig-secret', 'test-only-meta-secret', 'test-only-verify']) expect(text).not.toContain(secret);
  });

  it('keeps Share-to-Story off unless its own flag is exactly "true" (Stage 4)', () => {
    expect(instagramConfig(FULL)!.shareToStoryEnabled).toBe(false);
    expect(instagramConfig({ ...FULL, INSTAGRAM_SHARE_TO_STORY_ENABLED: '1' })!.shareToStoryEnabled).toBe(false);
    expect(instagramConfig({ ...FULL, INSTAGRAM_SHARE_TO_STORY_ENABLED: 'true' })!.shareToStoryEnabled).toBe(true);
    // The flag alone never turns Instagram on.
    expect(instagramConfig({ INSTAGRAM_SHARE_TO_STORY_ENABLED: 'true' })).toBeNull();
  });

  describe('optional Facebook Page login (Stage 4)', () => {
    const PAGE = { ...FULL, INSTAGRAM_PAGE_LOGIN_ENABLED: 'true', META_APP_ID: '9876543210' };

    it('is off unless the flag, Instagram, the Facebook app id and its secret are all set', () => {
      expect(pageLoginConfig(FULL)).toBeNull();
      expect(pageLoginConfig({ ...PAGE, INSTAGRAM_PAGE_LOGIN_ENABLED: 'yes' })).toBeNull();
      expect(pageLoginConfig({ ...PAGE, META_APP_ID: '' })).toBeNull();
      expect(pageLoginConfig({ ...PAGE, META_APP_ID: 'abc' })).toBeNull();
      expect(pageLoginConfig({ ...PAGE, META_APP_SECRET: '' })).toBeNull();
      expect(pageLoginConfig({ ...PAGE, INSTAGRAM_ENABLED: 'false' })).toBeNull();
      expect(pageLoginConfig({ ...PAGE, INSTAGRAM_APP_ID: '' })).toBeNull();
    });

    it('builds the redirect URI from APP_URL or an override, and takes the public app id as a fallback', () => {
      expect(pageLoginConfig(PAGE)).toEqual({
        appId: '9876543210', appSecret: 'test-only-meta-secret',
        redirectUri: 'https://app.example.test/api/instagram/page-login/callback',
      });
      expect(pageLoginConfig({ ...PAGE, INSTAGRAM_PAGE_LOGIN_REDIRECT_URI: 'https://other.example.test/cb' })!.redirectUri)
        .toBe('https://other.example.test/cb');
      expect(pageLoginConfig({ ...PAGE, META_APP_ID: '', NEXT_PUBLIC_META_APP_ID: '55' })!.appId).toBe('55');
      expect(pageLoginConfig({ ...PAGE, INSTAGRAM_PAGE_LOGIN_REDIRECT_URI: 'javascript:1' })).toBeNull();
    });

    it('tells the browser whether it is available, never a secret', () => {
      const status = instagramStatus(PAGE);
      expect(status).toMatchObject({ enabled: true, pageLoginAvailable: true });
      expect(JSON.stringify(status)).not.toContain('test-only-meta-secret');
    });
  });

  describe('Instagram API with Unified Login', () => {
    const UNIFIED = {
      INSTAGRAM_ENABLED: 'true', INSTAGRAM_WEBHOOK_VERIFY_TOKEN: 'test-only-verify', META_APP_ID: '1659296118988721',
      META_APP_SECRET_PRIMARY: 'test-only-primary', META_APP_SECRET: 'test-only-meta-a,test-only-meta-b',
      INSTAGRAM_UNIFIED_CONFIG_ID: '111222333', APP_URL: 'https://app.example.test',
    };

    it('needs the flag, the verify token, the Meta app id, a Meta secret and a numeric configuration id', () => {
      expect(unifiedLoginConfig(UNIFIED)).toEqual({
        appId: '1659296118988721', appSecret: 'test-only-primary', configId: '111222333', pageConfigId: null,
        redirectUri: 'https://app.example.test/api/instagram/unified/callback',
      });
      for (const key of ['INSTAGRAM_ENABLED', 'INSTAGRAM_WEBHOOK_VERIFY_TOKEN', 'META_APP_ID', 'INSTAGRAM_UNIFIED_CONFIG_ID', 'APP_URL'])
        expect(unifiedLoginConfig({ ...UNIFIED, [key]: '' }), key).toBeNull();
      expect(unifiedLoginConfig({ ...UNIFIED, META_APP_SECRET_PRIMARY: '', META_APP_SECRET: '' })).toBeNull();
      expect(unifiedLoginConfig({ ...UNIFIED, INSTAGRAM_UNIFIED_CONFIG_ID: '12ab' })).toBeNull();
      expect(unifiedLoginConfig({ ...UNIFIED, META_APP_ID: 'abc' })).toBeNull();
      expect(unifiedLoginConfig({ ...UNIFIED, INSTAGRAM_UNIFIED_REDIRECT_URI: 'javascript:1' })).toBeNull();
    });

    it('falls back to the first META_APP_SECRET and reads the optional Page configuration', () => {
      expect(unifiedLoginConfig({ ...UNIFIED, META_APP_SECRET_PRIMARY: '' })!.appSecret).toBe('test-only-meta-a');
      expect(unifiedLoginConfig({ ...UNIFIED, INSTAGRAM_UNIFIED_PAGE_CONFIG_ID: '444555' })!.pageConfigId).toBe('444555');
      expect(unifiedLoginConfig({ ...UNIFIED, INSTAGRAM_UNIFIED_PAGE_CONFIG_ID: 'nope' })!.pageConfigId).toBeNull();
    });

    it('turns Instagram on without the Instagram app, but not the Instagram Login routes', () => {
      expect(instagramLoginConfig(UNIFIED)).toBeNull();
      expect(pageLoginConfig({ ...UNIFIED, INSTAGRAM_PAGE_LOGIN_ENABLED: 'true' })).toBeNull();
      expect(instagramAvailable(UNIFIED)).toBe(true);
      const config = instagramConfig(UNIFIED)!;
      expect(config).toMatchObject({ instagramLogin: false, webhookVerifyToken: 'test-only-verify', appId: '1659296118988721' });
      expect(config.unified?.configId).toBe('111222333');
      // Every Meta secret may sign a webhook delivery.
      expect(config.webhookSecrets.split(',')).toEqual(['test-only-meta-a', 'test-only-meta-b', 'test-only-primary']);
      expect(instagramAvailable({ ...UNIFIED, INSTAGRAM_UNIFIED_CONFIG_ID: '' })).toBe(false);
    });

    it('keeps Instagram Login first when both are configured, and carries the Unified config', () => {
      const config = instagramConfig({ ...FULL, ...UNIFIED })!;
      expect(config).toMatchObject({ instagramLogin: true, appId: '1234567890', appSecret: 'test-only-ig-secret' });
      expect(config.unified?.appId).toBe('1659296118988721');
    });

    it('tells the browser which connect buttons exist, never a secret', () => {
      const status = instagramStatus({ ...UNIFIED, INSTAGRAM_UNIFIED_PAGE_CONFIG_ID: '444555' });
      expect(status).toMatchObject({
        enabled: true, instagramLoginAvailable: false, unifiedAvailable: true, unifiedPageAvailable: true, pageLoginAvailable: false,
      });
      const text = JSON.stringify(status);
      for (const secret of ['test-only-primary', 'test-only-meta-a', 'test-only-verify']) expect(text).not.toContain(secret);
    });
  });

  it('lists the scopes a feature lacks', () => {
    expect(missingScopes(['instagram_business_basic', 'instagram_business_manage_messages'], 'dm')).toEqual([]);
    expect(missingScopes(['instagram_business_basic', 'instagram_business_manage_messages'], 'comments'))
      .toEqual(['instagram_business_manage_comments']);
    expect(missingScopes([], 'dm')).toEqual(['instagram_business_basic', 'instagram_business_manage_messages']);
  });
});

describe('Instagram comment moderation (igp-d)', () => {
  it('is on only for a trimmed "true" with INSTAGRAM_ENABLED, and the status says so', () => {
    const on = { INSTAGRAM_COMMENT_MODERATION_ENABLED: 'true' };
    expect(instagramCommentModerationEnabled({ INSTAGRAM_ENABLED: 'true' })).toBe(false);
    expect(instagramCommentModerationEnabled(on)).toBe(false);
    for (const value of ['1', 'TRUE ', 'yes', ''])
      expect(instagramCommentModerationEnabled({ INSTAGRAM_ENABLED: 'true', INSTAGRAM_COMMENT_MODERATION_ENABLED: value }), value).toBe(false);
    expect(instagramCommentModerationEnabled({ INSTAGRAM_ENABLED: 'true', INSTAGRAM_COMMENT_MODERATION_ENABLED: ' true ' })).toBe(true);
    expect(instagramStatus({ ...FULL, ...on })).toMatchObject({ enabled: true, commentModerationEnabled: true });
    expect(instagramStatus(FULL)).not.toHaveProperty('commentModerationEnabled');
  });
});

describe('scheduled Instagram automations (Stage 5)', () => {
  it('stays off unless both INSTAGRAM_ENABLED and INSTAGRAM_SCHEDULED_AUTOMATIONS_ENABLED are "true"', () => {
    expect(instagramScheduledAutomationsEnabled({})).toBe(false);
    expect(instagramScheduledAutomationsEnabled({ INSTAGRAM_SCHEDULED_AUTOMATIONS_ENABLED: 'true' })).toBe(false);
    expect(instagramScheduledAutomationsEnabled({ INSTAGRAM_ENABLED: 'true', INSTAGRAM_SCHEDULED_AUTOMATIONS_ENABLED: '1' })).toBe(false);
    expect(instagramScheduledAutomationsEnabled({ INSTAGRAM_ENABLED: 'true', INSTAGRAM_SCHEDULED_AUTOMATIONS_ENABLED: ' true ' })).toBe(true);
  });
});

describe('ignoring replies under comments (igp-a)', () => {
  it('is on only with both switches, and the status says so', () => {
    const on = { INSTAGRAM_IGNORE_THREAD_REPLIES_ENABLED: 'true' };
    expect(instagramIgnoreThreadRepliesEnabled({})).toBe(false);
    expect(instagramIgnoreThreadRepliesEnabled({ INSTAGRAM_ENABLED: 'true' })).toBe(false);
    expect(instagramIgnoreThreadRepliesEnabled(on)).toBe(false);
    expect(instagramIgnoreThreadRepliesEnabled({ INSTAGRAM_ENABLED: 'true', INSTAGRAM_IGNORE_THREAD_REPLIES_ENABLED: '1' })).toBe(false);
    expect(instagramIgnoreThreadRepliesEnabled({ INSTAGRAM_ENABLED: 'true', ...on })).toBe(true);
    expect(instagramStatus({ ...FULL, ...on })).toMatchObject({ enabled: true, threadReplySettingsEnabled: true });
    expect(instagramStatus(FULL)).not.toHaveProperty('threadReplySettingsEnabled');
  });

  it('owner sending limits are off unless their own flag and INSTAGRAM_ENABLED are both true (igp-b)', () => {
    const on = { INSTAGRAM_OWNER_LIMITS_ENABLED: 'true' };
    for (const env of [{}, { INSTAGRAM_ENABLED: 'true' }, on, { INSTAGRAM_ENABLED: 'true', INSTAGRAM_OWNER_LIMITS_ENABLED: '1' }])
      expect(instagramOwnerLimitsEnabled(env)).toBe(false);
    expect(instagramOwnerLimitsEnabled({ INSTAGRAM_ENABLED: 'true', ...on })).toBe(true);
    expect(instagramStatus({ ...FULL, ...on })).toMatchObject({ enabled: true, ownerLimitsEnabled: true });
    expect(instagramStatus(FULL)).not.toHaveProperty('ownerLimitsEnabled');
  });
  it('limit protection is off unless its own flag is exactly "true" and INSTAGRAM_ENABLED is on (backlog 262)', () => {
    const on = { INSTAGRAM_LIMIT_PROTECTION_ENABLED: 'true' };
    for (const env of [{}, { INSTAGRAM_ENABLED: 'true' }, on, { INSTAGRAM_ENABLED: 'true', INSTAGRAM_LIMIT_PROTECTION_ENABLED: '1' }])
      expect(instagramLimitProtectionEnabled(env)).toBe(false);
    expect(instagramLimitProtectionEnabled({ INSTAGRAM_ENABLED: 'true', ...on })).toBe(true);
  });
  it('the backup public reply is off unless its own flag and INSTAGRAM_ENABLED are both true (igp-c)', () => {
    const on = { INSTAGRAM_BACKUP_PUBLIC_REPLY_ENABLED: 'true' };
    for (const env of [{}, { INSTAGRAM_ENABLED: 'true' }, on, { INSTAGRAM_ENABLED: 'true', INSTAGRAM_BACKUP_PUBLIC_REPLY_ENABLED: '1' }])
      expect(instagramBackupPublicReplyEnabled(env)).toBe(false);
    expect(instagramBackupPublicReplyEnabled({ INSTAGRAM_ENABLED: 'true', ...on })).toBe(true);
    expect(instagramStatus({ ...FULL, ...on })).toMatchObject({ enabled: true, backupPublicReplyEnabled: true });
    expect(instagramStatus(FULL)).not.toHaveProperty('backupPublicReplyEnabled');
  });
  it('hiding comments automatically needs its own flag, comment moderation and INSTAGRAM_ENABLED (igp-e)', () => {
    const on = { INSTAGRAM_ENABLED: 'true', INSTAGRAM_COMMENT_MODERATION_ENABLED: 'true', INSTAGRAM_COMMENT_AUTO_HIDE_ENABLED: 'true' };
    for (const key of Object.keys(on)) expect(instagramCommentAutoHideEnabled({ ...on, [key]: '' })).toBe(false);
    expect(instagramCommentAutoHideEnabled({ ...on, INSTAGRAM_COMMENT_AUTO_HIDE_ENABLED: '1' })).toBe(false);
    expect(instagramCommentAutoHideEnabled(on)).toBe(true);
    expect(instagramStatus({ ...FULL, ...on })).toMatchObject({ enabled: true, commentAutoHideEnabled: true });
    expect(instagramStatus({ ...FULL, INSTAGRAM_COMMENT_AUTO_HIDE_ENABLED: 'true' })).not.toHaveProperty('commentAutoHideEnabled');
  });
  it('account insights need IG_INSIGHTS_ENABLED and INSTAGRAM_ENABLED (v2.4-h)', () => {
    const on = { INSTAGRAM_ENABLED: 'true', IG_INSIGHTS_ENABLED: 'true' };
    for (const env of [{}, { INSTAGRAM_ENABLED: 'true' }, { IG_INSIGHTS_ENABLED: 'true' }, { ...on, IG_INSIGHTS_ENABLED: '1' }])
      expect(instagramInsightsEnabled(env)).toBe(false);
    expect(instagramInsightsEnabled(on)).toBe(true);
    expect(instagramStatus({ ...FULL, ...on })).toMatchObject({ enabled: true, accountInsightsEnabled: true });
    expect(instagramStatus(FULL)).not.toHaveProperty('accountInsightsEnabled');
  });
  it('collaboration invites need INSTAGRAM_COLLAB_INVITES_ENABLED and INSTAGRAM_ENABLED (A06 112)', () => {
    const on = { INSTAGRAM_ENABLED: 'true', INSTAGRAM_COLLAB_INVITES_ENABLED: 'true' };
    for (const env of [{}, { INSTAGRAM_ENABLED: 'true' }, { INSTAGRAM_COLLAB_INVITES_ENABLED: 'true' }, { ...on, INSTAGRAM_COLLAB_INVITES_ENABLED: 'TRUE' }])
      expect(instagramCollabInvitesEnabled(env)).toBe(false);
    expect(instagramCollabInvitesEnabled(on)).toBe(true);
    expect(instagramStatus({ ...FULL, ...on })).toMatchObject({ enabled: true, collabInvitesEnabled: true });
    expect(instagramStatus(FULL)).not.toHaveProperty('collabInvitesEnabled');
  });
  it('the opener choices, post links and the line for next posts need IG_COMMENT_SELLING_ENABLED and INSTAGRAM_ENABLED (backlog 254, 270)', () => {
    for (const env of [{}, { INSTAGRAM_ENABLED: 'true' }, { IG_COMMENT_SELLING_ENABLED: 'true' }, { INSTAGRAM_ENABLED: 'true', IG_COMMENT_SELLING_ENABLED: '1' }])
      expect(igCommentSellingEnabled(env)).toBe(false);
    expect(igCommentSellingEnabled({ INSTAGRAM_ENABLED: 'true', IG_COMMENT_SELLING_ENABLED: 'true' })).toBe(true);
  });
  it('caption codes need IG_CAPTION_CODE_ENABLED and INSTAGRAM_ENABLED (v2.4-d)', () => {
    const on = { INSTAGRAM_ENABLED: 'true', IG_CAPTION_CODE_ENABLED: 'true' };
    for (const env of [{}, { INSTAGRAM_ENABLED: 'true' }, { IG_CAPTION_CODE_ENABLED: 'true' }, { ...on, IG_CAPTION_CODE_ENABLED: '1' }])
      expect(igCaptionCodeEnabled(env)).toBe(false);
    expect(igCaptionCodeEnabled(on)).toBe(true);
    expect(instagramStatus({ ...FULL, ...on })).toMatchObject({ enabled: true, captionCodeEnabled: true });
    expect(instagramStatus(FULL)).not.toHaveProperty('captionCodeEnabled');
  });
  it('the shared-post trigger needs IG_SHARE_TRIGGER_ENABLED and INSTAGRAM_ENABLED (v2.4-b)', () => {
    const on = { INSTAGRAM_ENABLED: 'true', IG_SHARE_TRIGGER_ENABLED: 'true' };
    for (const env of [{}, { INSTAGRAM_ENABLED: 'true' }, { IG_SHARE_TRIGGER_ENABLED: 'true' }, { ...on, IG_SHARE_TRIGGER_ENABLED: '1' }])
      expect(instagramSharedPostTriggerEnabled(env)).toBe(false);
    expect(instagramSharedPostTriggerEnabled(on)).toBe(true);
    expect(instagramSharedPostTriggerEnabled({ ...on, IG_SHARE_TRIGGER_ENABLED: ' true ' })).toBe(true);
    expect(instagramStatus({ ...FULL, ...on })).toMatchObject({ enabled: true, sharedPostTriggerEnabled: true });
    expect(instagramStatus(FULL)).not.toHaveProperty('sharedPostTriggerEnabled');
  });
  it('connecting several accounts at once needs IG_MULTI_CONNECT_ENABLED and INSTAGRAM_ENABLED (v3.3-c)', () => {
    const on = { INSTAGRAM_ENABLED: 'true', IG_MULTI_CONNECT_ENABLED: 'true' };
    for (const env of [{}, { INSTAGRAM_ENABLED: 'true' }, { IG_MULTI_CONNECT_ENABLED: 'true' }, { ...on, IG_MULTI_CONNECT_ENABLED: '1' }])
      expect(igMultiConnectEnabled(env)).toBe(false);
    expect(igMultiConnectEnabled(on)).toBe(true);
    expect(instagramStatus({ ...FULL, ...on })).toMatchObject({ enabled: true, multiConnectEnabled: true });
    expect(instagramStatus(FULL)).not.toHaveProperty('multiConnectEnabled');
  });
  it('publishing posts needs IG_PUBLISHING_ENABLED and INSTAGRAM_ENABLED (v3.3-d)', () => {
    const on = { INSTAGRAM_ENABLED: 'true', IG_PUBLISHING_ENABLED: 'true' };
    for (const env of [{}, { INSTAGRAM_ENABLED: 'true' }, { IG_PUBLISHING_ENABLED: 'true' }, { ...on, IG_PUBLISHING_ENABLED: '1' }])
      expect([igPublishingSwitchOn(env), igPublishingEnabled(WS_A, env), igPublishingEnabled(WS_A, { ...env, IG_PUBLISHING_ACCOUNTS: WS_A })]).toEqual([false, false, false]);
    expect([igPublishingSwitchOn(on), igPublishingEnabled(WS_A, on)]).toEqual([true, true]);
    // It depends on the workspace, so the status route says it.
    expect(instagramStatus({ ...FULL, ...on })).not.toHaveProperty('publishingEnabled');
  });
  it.each([
    ['not set', undefined, true, true],
    ['empty', '', true, true],
    ['only spaces', '  ', true, true],
    ['one workspace, in capitals and with spaces', ` ${WS_A.toUpperCase()} , `, true, false],
    ['both', `${WS_A},${WS_B}`, true, true],
    ['one valid and one malformed id', `${WS_A},${WS_B.slice(0, -1)}`, true, false],
    ['no valid id', 'true', false, false],
    ['only a comma', ',', false, false],
    ['ids without a comma between them', `${WS_A} ${WS_B}`, false, false],
  ])('IG_PUBLISHING_ACCOUNTS limits posting to its workspaces: %s (v3.3-d)', (_name, value, a, b) => {
    const env = { INSTAGRAM_ENABLED: 'true', IG_PUBLISHING_ENABLED: 'true', IG_PUBLISHING_ACCOUNTS: value };
    expect([igPublishingEnabled(WS_A, env), igPublishingEnabled(WS_B, env)]).toEqual([a, b]);
  });
  it('reads the posts that waiting triggers are linked to with either switch, for the workspaces that may post (v3.3-e)', () => {
    const read = (env: Record<string, string>) => [igPostBindingsEnabled(WS_A, env), igPostBindingsEnabled(WS_B, env)];
    const on = { INSTAGRAM_ENABLED: 'true' };
    expect(read(on)).toEqual([false, false]);
    expect(read({ IG_CAPTION_CODE_ENABLED: 'true', IG_PUBLISHING_ENABLED: 'true' })).toEqual([false, false]);
    expect(read({ ...on, IG_CAPTION_CODE_ENABLED: 'true' })).toEqual([true, true]);
    expect(read({ ...on, IG_PUBLISHING_ENABLED: 'true', IG_PUBLISHING_ACCOUNTS: WS_A })).toEqual([true, false]);
    expect(igCaptionCodeEnabled({ ...on, IG_PUBLISHING_ENABLED: 'true' })).toBe(false);
  });
  it.each([
    ['IG_COMMENT_MATCH_V2_ENABLED', igCommentMatchV2Enabled, 'commentMatchV2Enabled'],
    ['IG_PUBLIC_REPLY_V2_ENABLED', igPublicReplyV2Enabled, 'publicReplyV2Enabled'],
    ['IG_DEFAULT_REPLY_V2_ENABLED', igDefaultReplyV2Enabled, 'defaultReplyV2Enabled'],
    ['IG_FOLLOW_GATE_V2_ENABLED', igFollowGateV2Enabled, 'followGateV2Enabled'],
  ] as const)('%s needs INSTAGRAM_ENABLED, exactly true, and has its own status field (v3.3-a, v3.3-b)', (name, enabled, field) => {
    const on = { INSTAGRAM_ENABLED: 'true', [name]: 'true' };
    for (const env of [{}, { INSTAGRAM_ENABLED: 'true' }, { [name]: 'true' }, { ...on, [name]: '1' }]) expect(enabled(env)).toBe(false);
    expect(enabled(on)).toBe(true);
    const fields = ['commentMatchV2Enabled', 'publicReplyV2Enabled', 'defaultReplyV2Enabled', 'followGateV2Enabled'];
    const status = instagramStatus({ ...FULL, ...on });
    for (const key of fields) expect(key in status, key).toBe(key === field);
    for (const key of fields) expect(instagramStatus(FULL)).not.toHaveProperty(key);
  });
});

describe('profile photo switch', () => {
  it('is on only for exactly "true" and only while INSTAGRAM_ENABLED is on', () => {
    expect(instagramProfilePhotosEnabled({})).toBe(false);
    expect(instagramProfilePhotosEnabled({ INSTAGRAM_ENABLED: 'true' })).toBe(false);
    expect(instagramProfilePhotosEnabled({ INSTAGRAM_PROFILE_PHOTOS_ENABLED: 'true' })).toBe(false);
    expect(instagramProfilePhotosEnabled({ INSTAGRAM_ENABLED: 'true', INSTAGRAM_PROFILE_PHOTOS_ENABLED: '1' })).toBe(false);
    expect(instagramProfilePhotosEnabled({ INSTAGRAM_ENABLED: 'true', INSTAGRAM_PROFILE_PHOTOS_ENABLED: ' true ' })).toBe(true);
  });
});

describe('comment catch-up switch (v2.4-a)', () => {
  it('is on only for exactly "true" and only while INSTAGRAM_ENABLED is on', () => {
    expect(igCommentCatchupEnabled({})).toBe(false);
    expect(igCommentCatchupEnabled({ IG_COMMENT_CATCHUP_ENABLED: 'true' })).toBe(false);
    expect(igCommentCatchupEnabled({ INSTAGRAM_ENABLED: 'true', IG_COMMENT_CATCHUP_ENABLED: '1' })).toBe(false);
    expect(igCommentCatchupEnabled({ INSTAGRAM_ENABLED: 'true', IG_COMMENT_CATCHUP_ENABLED: 'TRUE' })).toBe(false);
    expect(igCommentCatchupEnabled({ INSTAGRAM_ENABLED: 'false', IG_COMMENT_CATCHUP_ENABLED: 'true' })).toBe(false);
    expect(igCommentCatchupEnabled({ INSTAGRAM_ENABLED: 'true', IG_COMMENT_CATCHUP_ENABLED: ' true ' })).toBe(true);
  });
});

describe('ad comments switch (v2.4-c)', () => {
  it('is on only for exactly "true" and only while INSTAGRAM_ENABLED is on', () => {
    expect(igAdCommentsEnabled({})).toBe(false);
    expect(igAdCommentsEnabled({ IG_AD_COMMENTS_ENABLED: 'true' })).toBe(false);
    expect(igAdCommentsEnabled({ INSTAGRAM_ENABLED: 'true', IG_AD_COMMENTS_ENABLED: '1' })).toBe(false);
    expect(igAdCommentsEnabled({ INSTAGRAM_ENABLED: 'true', IG_AD_COMMENTS_ENABLED: 'TRUE' })).toBe(false);
    expect(igAdCommentsEnabled({ INSTAGRAM_ENABLED: 'true', IG_AD_COMMENTS_ENABLED: 'true' })).toBe(true);
  });
  it('instagramStatus says adCommentsEnabled only while the switch is on', () => {
    const off = instagramStatus(FULL);
    expect(off.enabled && 'adCommentsEnabled' in off).toBe(false);
    expect(instagramStatus({ ...FULL, IG_AD_COMMENTS_ENABLED: 'true' })).toMatchObject({ enabled: true, adCommentsEnabled: true });
  });
});
