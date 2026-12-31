// The quick-automation wizard form: every box maps to a field the API takes,
// and a refused field the form has no box for is reported, never swallowed.
import { describe, expect, it } from 'vitest';

import {
  formFieldFor, previewHandle, wizardAnswersFromFlow, wizardBody, wizardFormProblem, WIZARD_FORM_FIELDS, type CommentChoices, type WizardId,
} from './wizard-form';
import { buildWizardFlow, INSTAGRAM_WIZARDS, parseWizardInput, WIZARD_FIELDS } from './wizards';

describe('wizard form fields', () => {
  it('covers exactly the three wizards the API offers', () => {
    expect(Object.keys(WIZARD_FORM_FIELDS).sort()).toEqual([...INSTAGRAM_WIZARDS].sort());
  });

  it.each(INSTAGRAM_WIZARDS.map((w) => [w] as const))('%s: every box is a field the API accepts', (wizard) => {
    for (const box of WIZARD_FORM_FIELDS[wizard]) {
      const apiField = box === 'public_reply' ? 'public_replies' : box;
      expect(WIZARD_FIELDS[wizard], box).toContain(apiField);
      expect(formFieldFor(wizard, apiField)).toBe(box);
    }
  });

  it('has no box for the body, the wizard or the post scope, so the page shows those as a toast', () => {
    const wizards: WizardId[] = ['comment_links', 'grow_followers', 'story_leads'];
    for (const wizard of wizards) {
      for (const field of ['body', 'wizard', 'post_scope', 'reactions', 'account_id', 'ask_email', 'ask_follow', 'ask_follow_up']) {
        expect(formFieldFor(wizard, field)).toBeNull();
      }
    }
    // A story wizard has no comment boxes, and the post picker belongs to the comment wizards.
    expect(formFieldFor('story_leads', 'link_url')).toBeNull();
    expect(formFieldFor('story_leads', 'media_ids')).toBeNull();
    expect(formFieldFor('comment_links', 'media_ids')).toBe('media_ids');
    expect(formFieldFor('comment_links', 'more_links')).toBe('more_links');
    expect(formFieldFor('grow_followers', 'email_prompt')).toBeNull();
  });
});

describe('the body the setup form sends', () => {
  const values = {
    keywords: 'price, link', message: 'Hi', opt_in_label: 'Send it', card_title: 'Here you go', link_label: 'Open', link_url: 'https://x.example',
    email_prompt: 'Email?', email_error: 'Try again', follow_prompt: 'Follow us', followed_label: 'Done',
  };
  const choices: CommentChoices = {
    postScope: 'any', mediaIds: ['999'], words: 'specific', replyOn: true, replies: ['Sent!', ' ', 'DM sent'],
    askEmail: false, askFollow: false, moreLinks: [], followUp: false, followUpHours: 22,
  };

  it('sends the words only for "specific words", and the rotating replies only while the reply switch is on', () => {
    const body = wizardBody('comment_links', values, choices, false);
    expect(body).toMatchObject({ post_scope: 'any', keywords: ['price', 'link'], public_replies: ['Sent!', 'DM sent'] });
    expect(body).not.toHaveProperty('media_ids');
    expect(wizardBody('comment_links', values, { ...choices, words: 'any', replyOn: false }, false))
      .toMatchObject({ keywords: [], public_replies: [] });
  });

  it('sends the chosen posts only for "a specific post or reel"', () => {
    expect(wizardBody('comment_links', values, { ...choices, postScope: 'specific' }, false))
      .toMatchObject({ post_scope: 'specific', media_ids: ['999'] });
  });

  it('sends the email and follow copy only while their switch is on, and drops empty link rows', () => {
    const off = wizardBody('comment_links', values, { ...choices, moreLinks: [{ label: '', url: '' }] }, false);
    expect(off).toMatchObject({ ask_email: false, ask_follow: false, more_links: [] });
    expect(off).not.toHaveProperty('email_prompt');
    expect(off).not.toHaveProperty('follow_prompt');
    const on = wizardBody('comment_links', values,
      { ...choices, askEmail: true, askFollow: true, moreLinks: [{ label: 'Pricing', url: 'https://x.example/p' }] }, false);
    expect(on).toMatchObject({
      ask_email: true, email_prompt: 'Email?', email_error: 'Try again', ask_follow: true, follow_prompt: 'Follow us',
      followed_label: 'Done', more_links: [{ label: 'Pricing', url: 'https://x.example/p' }],
    });
  });

  it('sends the follow choices only while the follow is asked, and an emptied number of tries too, so it is refused (v3.3-b)', () => {
    const picked = { ...choices, followRemember: true, followMaxTries: 0 };
    expect(wizardBody('comment_links', values, picked, false)).not.toHaveProperty('follow_max_tries');
    expect(wizardBody('comment_links', values, { ...picked, askFollow: true }, false)).toMatchObject({ follow_remember: true, follow_max_tries: 0 });
    expect(wizardBody('grow_followers', values, picked, false)).toMatchObject({ follow_remember: true, follow_max_tries: 0 });
  });

  it('sends the follow-up and its wait only while its switch is on', () => {
    const off = wizardBody('comment_links', { ...values, follow_up_text: 'Still keen?' }, choices, false);
    expect(off).toMatchObject({ ask_follow_up: false });
    expect(off).not.toHaveProperty('follow_up_text');
    expect(off).not.toHaveProperty('follow_up_hours');
    expect(wizardBody('comment_links', { ...values, follow_up_text: 'Still keen?' }, { ...choices, followUp: true, followUpHours: 6 }, false))
      .toMatchObject({ ask_follow_up: true, follow_up_text: 'Still keen?', follow_up_hours: 6 });
  });

  it('every key the comment-link body carries is one the API accepts', () => {
    const body = wizardBody('comment_links', { ...values, follow_up_text: 'Still keen?' },
      { ...choices, postScope: 'specific', askEmail: true, askFollow: true, followUp: true }, false);
    for (const key of Object.keys(body)) expect(WIZARD_FIELDS.comment_links, key).toContain(key);
    for (const key of Object.keys(wizardBody('grow_followers', values, choices, false))) expect(WIZARD_FIELDS.grow_followers, key).toContain(key);
  });

  it('stops before sending when no post is chosen or no word is given', () => {
    expect(wizardFormProblem('comment_links', values, { ...choices, postScope: 'specific', mediaIds: [] }))
      .toEqual({ field: 'media_ids', problem: 'posts' });
    expect(wizardFormProblem('comment_links', { ...values, keywords: ' , ' }, choices)).toEqual({ field: 'keywords', problem: 'keywords' });
    expect(wizardFormProblem('comment_links', values, choices)).toBeNull();
    expect(wizardFormProblem('story_leads', {}, { ...choices, postScope: 'specific', mediaIds: [] })).toBeNull();
  });
});

describe('the preview account (quick automations)', () => {
  const shop = { id: 'a1', username: 'shop' };
  const studio = { id: 'a2', username: 'studio' };
  it('shows the only account, the chosen one with two or more, and none without a choice', () => {
    expect(previewHandle([], null)).toBeNull();
    expect(previewHandle([shop], null)).toBe('shop');
    expect(previewHandle([shop, studio], 'a2')).toBe('studio');
    expect(previewHandle([shop, studio], null)).toBeNull();
    expect(previewHandle([shop, studio], 'gone')).toBeNull();
  });
});

describe('reading a guided setup flow back into the form', () => {
  const NOW = new Date('2026-11-10T09:00:00.000Z');
  const values = { keywords: 'price', message: 'Hi', opt_in_label: 'Send it', card_title: 'Here you go', link_label: 'Open', link_url: 'https://x.example',
    email_prompt: 'Email?', email_error: 'Try again', follow_prompt: 'Follow us', followed_label: 'Done', follow_up_text: 'Still keen?' };
  const base: CommentChoices = { postScope: 'any', mediaIds: [], words: 'specific', replyOn: true, replies: ['Sent!'], askEmail: false, askFollow: false,
    moreLinks: [], followUp: false, followUpHours: 22 };
  const flowOf = (choices: CommentChoices) => {
    const draft = buildWizardFlow(parseWizardInput(wizardBody('comment_links', values, choices, false)), NOW);
    return { flow: { trigger_type: draft.trigger_type, trigger_config: draft.trigger_config, channel_scope: 'instagram' }, nodes: draft.nodes };
  };

  it.each([
    ['no follow-up', base],
    ['a follow-up after 6 hours', { ...base, followUp: true, followUpHours: 6 }],
    ['a follow gate that remembers and lets people pass (v3.3-b)', { ...base, askFollow: true, followRemember: true, followMaxTries: 2 }],
    ['a follow-up with every other step on', { ...base, askEmail: true, askFollow: true, followUp: true, followUpHours: 1,
      moreLinks: [{ label: 'Pricing', url: 'https://x.example/p' }] }],
  ])('gives back the answers it was built from: %s', (_name, choices) => {
    const { flow, nodes } = flowOf(choices);
    const back = wizardAnswersFromFlow(flow, nodes);
    expect(back?.choices).toEqual(choices);
    if (choices.followUp) expect(back?.values.follow_up_text).toBe('Still keen?');
    else expect(back?.values).not.toHaveProperty('follow_up_text');
  });

  it('opens the flow builder instead when the follow-up was changed in ways the form cannot show', () => {
    const { flow, nodes } = flowOf({ ...base, followUp: true });
    const edit = (key: string, patch: Record<string, unknown>) =>
      nodes.map((n) => (n.node_key === key ? { ...n, config: { ...(n.config as object), ...patch } } : n));
    expect(wizardAnswersFromFlow(flow, edit('wait', { amount: 30 }))).toBeNull();
    // A06: something a flow file could not bring over is filled in there, wherever it is.
    expect(wizardAnswersFromFlow({ ...flow, trigger_config: { ...flow.trigger_config, to_fill: { instagram_account_id: true } } }, nodes)).toBeNull();
    expect(wizardAnswersFromFlow({ ...flow, fallback_policy: { to_fill: { entry_limit: true } } }, nodes)).toBeNull();
    expect(wizardAnswersFromFlow({ ...flow, fallback_policy: {} }, nodes)).not.toBeNull();
    expect(wizardAnswersFromFlow(flow, edit('wait', { unit: 'days' }))).toBeNull();
    expect(wizardAnswersFromFlow(flow, edit('clicked', { false_next: 'end' }))).toBeNull();
    expect(wizardAnswersFromFlow(flow, edit('link', { track_clicks: false }))).toBeNull();
    expect(wizardAnswersFromFlow(flow, edit('reminder', { extra: 1 }))).toBeNull();
    expect(wizardAnswersFromFlow(flow, nodes.filter((n) => n.node_key !== 'reminder'))).toBeNull();
    // igp-c: a public reply kept as a backup has no box in the form.
    expect(wizardAnswersFromFlow({ ...flow, trigger_config: { ...flow.trigger_config, public_reply_when: 'dm_refused' } }, nodes)).toBeNull();
    // v2.4-d: a caption-code trigger opens in the builder.
    expect(wizardAnswersFromFlow({ ...flow, trigger_config: { ...flow.trigger_config, post_scope: 'caption_code' } }, nodes)).toBeNull();
    expect(wizardAnswersFromFlow({ ...flow, trigger_config: { ...flow.trigger_config, post_scope: 'caption_code', caption_code: 'bx4k2p',
      code_after: '2026-12-19T00:00:00Z' } }, nodes)).toBeNull();
  });
});
