// Every Instagram Graph call for an account goes to the host of the account's
// connection kind: Instagram Login -> graph.instagram.com, a Facebook Page
// connection -> graph.facebook.com, Unified Login -> graph.facebook.com (its own
// version). Two guards: the behaviour of each per-account call under
// onConnection, and a source scan that fails when any caller outside graph.ts
// makes one of these calls without onConnection(kind, ...) on the same line
// (before Unified Login only the Page unsubscribe was wrapped, so Page accounts'
// sends went to graph.instagram.com).
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  answerCollabInvite, commentOnMedia, connectionKindOf, createCarouselItem, createContainer, deleteComment, findPublishedPost, getContainerState, getPublishedPost, getPublishingLimit, publishContainer,
  getAccountInsights, getComment, getFollowersCount, getInstagramAccount, getMe, getMediaCommentsEnabled, getProfile, listCollabInvites, listMedia, listMediaComments,
  listMediaPage, onConnection, replyToComment, setCommentHidden, setMediaCommentsEnabled,
  sendAttachment, sendButtonTemplate, sendGenericTemplate, sendPrivateReply, sendQuickReplies, sendReaction, sendText, sendTypingOn,
  setIceBreakers, setPersistentMenu, subscribe, unsubscribe,
} from './graph';

const IG = '17841400000000001';
const IGSID = '900001';
const TOKEN = 'test-only-token';
const fetchMock = vi.fn();

/** Every per-account Graph call, with arguments that pass validation. */
const CALLS: Record<string, () => Promise<unknown>> = {
  sendText: () => sendText(IG, TOKEN, IGSID, 'hi'),
  sendAttachment: () => sendAttachment(IG, TOKEN, IGSID, { type: 'image', url: 'https://cdn.example.test/a.png' }),
  sendReaction: () => sendReaction(IG, TOKEN, IGSID, 'mid.1', true),
  sendTypingOn: () => sendTypingOn(IG, TOKEN, IGSID),
  sendQuickReplies: () => sendQuickReplies(IG, TOKEN, IGSID, 'pick', [{ title: 'A', payload: 'a' }]),
  sendGenericTemplate: () => sendGenericTemplate(IG, TOKEN, IGSID, [{ title: 'Card' }]),
  sendButtonTemplate: () => sendButtonTemplate(IG, TOKEN, IGSID, 'text', [{ type: 'postback', title: 'Go', payload: 'go' }]),
  sendPrivateReply: () => sendPrivateReply(IG, TOKEN, '1700001', 'thanks'),
  replyToComment: () => replyToComment('1700001', TOKEN, 'thanks'),
  commentOnMedia: () => commentOnMedia('1800001', TOKEN, 'More in our bio'),
  getComment: () => getComment('1700001', TOKEN),
  getProfile: () => getProfile(IGSID, TOKEN),
  listMedia: () => listMedia(IG, TOKEN),
  listMediaPage: () => listMediaPage(IG, TOKEN),
  setIceBreakers: () => setIceBreakers(IG, TOKEN, [{ question: 'Hours?', payload: 'hours' }]),
  setPersistentMenu: () => setPersistentMenu(IG, TOKEN, [{ type: 'postback', title: 'Menu', payload: 'menu:1' }]),
  subscribe: () => subscribe(IG, TOKEN, ['messages']),
  unsubscribe: () => unsubscribe(IG, TOKEN),
  getMe: () => getMe(TOKEN),
  getInstagramAccount: () => getInstagramAccount(IG, TOKEN),
  listMediaComments: () => listMediaComments('1800001', TOKEN),
  getMediaCommentsEnabled: () => getMediaCommentsEnabled('1800001', TOKEN),
  setCommentHidden: () => setCommentHidden('1700001', TOKEN, true),
  deleteComment: () => deleteComment('1700001', TOKEN),
  setMediaCommentsEnabled: () => setMediaCommentsEnabled('1800001', TOKEN, false),
  getAccountInsights: () => getAccountInsights(IG, TOKEN, { metrics: ['reach'], period: 'day' }),
  getFollowersCount: () => getFollowersCount(IG, TOKEN),
  createCarouselItem: () => createCarouselItem(IG, TOKEN, { type: 'picture', url: 'https://cdn.example.test/a.jpg' }),
  createContainer: () => createContainer(IG, TOKEN, { kind: 'picture', file: { type: 'picture', url: 'https://cdn.example.test/a.jpg' } }),
  getContainerState: () => getContainerState('1900001', TOKEN),
  publishContainer: () => publishContainer(IG, TOKEN, '1900001'),
  getPublishingLimit: () => getPublishingLimit(IG, TOKEN),
  getPublishedPost: () => getPublishedPost('1800001', TOKEN),
  findPublishedPost: () => findPublishedPost(IG, TOKEN, { kind: 'reel', caption: null, since: new Date(0) }),
  listCollabInvites: () => listCollabInvites(IG, TOKEN),
  answerCollabInvite: () => answerCollabInvite(IG, TOKEN, '1800001', true),
};

beforeEach(() => {
  fetchMock.mockReset();
  // One answer that satisfies every call above.
  fetchMock.mockImplementation(async () => new Response(JSON.stringify({
    message_id: 'mid.2', recipient_id: IGSID, id: '1700002', user_id: IG, success: true, result: 'success', data: [], status_code: 'FINISHED',
  }), { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

const lastUrl = () => new URL(String(fetchMock.mock.calls.at(-1)![0]));

describe('host per connection kind', () => {
  it.each(Object.keys(CALLS))('%s follows the account\'s connection kind', async (name) => {
    await onConnection('unified', CALLS[name]);
    expect(lastUrl().host).toBe('graph.facebook.com');
    expect(lastUrl().pathname.startsWith('/v27.0/')).toBe(true);

    await onConnection('facebook_page', CALLS[name]);
    expect(lastUrl().host).toBe('graph.facebook.com');
    expect(lastUrl().pathname.startsWith('/v26.0/')).toBe(true);

    await onConnection('instagram_login', CALLS[name]);
    expect(lastUrl().host).toBe('graph.instagram.com');
    await onConnection(null, CALLS[name]);
    expect(lastUrl().host).toBe('graph.instagram.com');
    // The token is a bearer header, never in the URL.
    expect(String(fetchMock.mock.calls.at(-1)![0])).not.toContain(TOKEN);
  });

  it('keeps the kind across awaits inside the wrapped work, and never leaks it outside', async () => {
    await onConnection('unified', async () => {
      await Promise.resolve();
      await sendText(IG, TOKEN, IGSID, 'one');
      expect(lastUrl().host).toBe('graph.facebook.com');
    });
    await sendText(IG, TOKEN, IGSID, 'two');
    expect(lastUrl().host).toBe('graph.instagram.com');
  });

  it('reads stored kinds defensively', () => {
    expect(connectionKindOf('unified')).toBe('unified');
    expect(connectionKindOf('facebook_page')).toBe('facebook_page');
    expect(connectionKindOf('instagram_login')).toBe('instagram_login');
    expect(connectionKindOf(null)).toBe('instagram_login');
    expect(connectionKindOf('something_else')).toBe('instagram_login');
  });
});

describe('every caller names the connection kind', () => {
  const SRC = join(process.cwd(), 'src');
  const files = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
  });
  const CALL = new RegExp(`\\b(${Object.keys(CALLS).join('|')})\\(`);

  it('wraps each per-account Graph call outside graph.ts in onConnection(kind, ...)', { timeout: 60_000 }, () => {
    const offenders: string[] = [];
    let checked = 0;
    for (const file of files(SRC)) {
      const text = readFileSync(file, 'utf8');
      // Only modules that import the Instagram Graph client (other modules have their own setIceBreakers etc.).
      if (/[\\/]instagram[\\/]graph\.ts$/.test(file) || !/from ['"](\.\/graph|@\/lib\/instagram\/graph)['"]/.test(text)) continue;
      text.split('\n').forEach((line, index) => {
        if (!CALL.test(line) || /^\s*(\/\/|\*|import|export)/.test(line) || /\bfunction\s/.test(line)) return;
        checked++;
        if (!line.includes('onConnection(')) offenders.push(`${relative(process.cwd(), file)}:${index + 1}`);
      });
    }
    expect(offenders).toEqual([]);
    // The scan found the callers (sends, comments, media, profile, messenger profile, subscriptions, health).
    expect(checked).toBeGreaterThanOrEqual(20);
  });
});
