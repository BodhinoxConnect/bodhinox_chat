import { describe, expect, it } from 'vitest';

import en from '../../../messages/en.json';
import { messageAt, neutralRefusal, STORE_APP_WORDING, withStoreAppWording } from './store-app-wording';

const ASKS = /upgrad|see plans|see pricing|choose a plan|choose or change your plan|buy an add-on|add-on packs|change your plan|\bpay in Settings/i;

/** Messages that ask to upgrade but are never shown in the Android app, with why. */
const NOT_SHOWN: [RegExp, string][] = [
  [/^Billing\.(?!trial\.(ended|paused)$)/, 'the billing screen and the bodies of its notifications'],
  [/^Settings\.(addOns|planDowngrade)\./, 'inside the billing screen'],
  [/^Validation\.billing\.addOns\./, 'answers to buying an add-on'],
  [/^Platform\./, 'the operator console'],
  [/^Marketing\.(landing\.ctaSecondary|pricing\.)/, 'links to the prices and the prices page'],
  [/^Sidebar\.upgrade$|^Plan\.(upgrade|lockedCta|lockedAskAdmin)$/, 'pills, links and a line hidden by globals.css'],
  [/^(Channels\.picker\.upgrade|ChannelGate\.seePlans|AiStudio\.where\.seePlans|Webchat\.settings\.upgrade|AiKnowledgeSources\.upgradeForStorage)$/, 'links to the plan page'],
  [/^Flows\.builder\.form\.aiReplyInstructionsPlaceholder$/, "an example about the customer's own plans"],
];

function leaves(node: unknown, path = ''): [string, string][] {
  if (typeof node === 'string') return [[path, node]];
  return Object.entries((node ?? {}) as Record<string, unknown>).flatMap(([key, value]) => leaves(value, path ? `${path}.${key}` : key));
}

describe('wording inside the Android app', () => {
  const app = withStoreAppWording(en);

  it('nothing shown there asks to buy or upgrade', () => {
    const left = leaves(app).filter(([path, text]) => ASKS.test(text) && !NOT_SHOWN.some(([rule]) => rule.test(path)));
    expect(left).toEqual([]);
  });

  it('every replacement names two messages that exist', () => {
    const missing = Object.entries(STORE_APP_WORDING).flat().filter((path) => messageAt(en, path) === undefined);
    expect(missing).toEqual([]);
  });

  it('changes only the listed messages and leaves the catalogue itself alone', () => {
    const before = JSON.stringify(en);
    const changed = leaves(withStoreAppWording(en)).filter(([path, text]) => messageAt(en, path) !== text).map(([path]) => path);
    expect(changed.sort()).toEqual(Object.keys(STORE_APP_WORDING).sort());
    expect(JSON.stringify(en)).toBe(before);
  });

  it('works on a catalogue without these messages (the website chat frame)', () => {
    expect(withStoreAppWording({ WebchatWidget: { title: 'Chat' } })).toEqual({ WebchatWidget: { title: 'Chat' } });
  });
});

describe('neutralRefusal', () => {
  const refused = 'Not available on your current plan.';
  const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const read = async (response: Response) => (await neutralRefusal(response, refused)).json();

  it('replaces the plan refusal in both answer shapes and keeps the status and the other fields', async () => {
    const next = await neutralRefusal(answer(402, { error: { code: 'plan_limit', message: 'The Free plan allows up to 1 flows. Upgrade for more.' }, id: 7 }), refused);
    expect(next.status).toBe(402);
    expect(await next.json()).toEqual({ error: { code: 'plan_limit', message: refused }, id: 7 });
    expect(await read(answer(402, { error: 'Ads are not included in the Free plan. Upgrade to use them.' }))).toEqual({ error: refused });
  });

  it('keeps codes, other refusals and successful answers', async () => {
    expect(await read(answer(402, { error: 'plan_limit' }))).toEqual({ error: 'plan_limit' });
    const support = { error: { code: 'workspace_admin_suspended', message: 'Bodhinox support has paused sending.' } };
    expect(await read(answer(402, support))).toEqual(support);
    expect(await read(answer(404, { error: 'Not found here' }))).toEqual({ error: 'Not found here' });
    const ok = answer(200, { error: 'Upgrade or restore it' });
    expect(await neutralRefusal(ok, refused)).toBe(ok);
    const html = new Response('<p>Upgrade</p>', { status: 502 });
    expect(await neutralRefusal(html, refused)).toBe(html);
  });

  it('drops the upgrade from the archived-item refusal', async () => {
    expect(await read(answer(400, { error: 'This list is archived because of your plan. Upgrade or restore it to use it in a campaign' })))
      .toEqual({ error: 'This list is archived because of your plan. Restore it to use it in a campaign' });
  });
});
