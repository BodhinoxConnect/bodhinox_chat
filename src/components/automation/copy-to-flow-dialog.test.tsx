import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it } from 'vitest';
import en from '../../../messages/en.json';
import { CopyToFlowReport } from './copy-to-flow-dialog';
import type { CopyToFlowResult } from './automation-actions';

const FLOW = '0d0d0d0d-0000-4000-8000-000000000001';
const result = (over: Partial<CopyToFlowResult> = {}): CopyToFlowResult => ({
  flow: { id: FLOW, name: 'Welcome (flow)', status: 'draft', channel_scope: 'whatsapp' },
  mapped: [{ kind: 'trigger', from: 'keyword_match', to: 'keyword' }, { kind: 'step', from: 'notify_team', to: 'actions:notify_team' }],
  issues: [],
  publish_issues: [],
  replay: false,
  ...over,
});
const render = (r: CopyToFlowResult, opts: { ruleOn?: boolean; canTurnOff?: boolean } = {}) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
    <CopyToFlowReport result={r} ruleOn={opts.ruleOn ?? true} canTurnOff={opts.canTurnOff ?? true} turningOff={false}
      onTurnOff={() => {}} onClose={() => {}} />
  </NextIntlClientProvider>,
);

describe('Copy to a flow report (V1 P3 row 10b)', () => {
  it('lists what was copied, says the rule keeps running and links the draft', () => {
    const html = render(result());
    expect(html).toContain('Keyword match');
    expect(html).toContain('A message contains a keyword');
    expect(html).toContain('Notify the team');
    expect(html).toContain('Everything copied one to one.');
    expect(html).toContain('The draft passes the publish checks.');
    expect(html).toContain('The rule keeps running until you turn it off.');
    expect(html).toContain(`href="/whatsapp/flows/${FLOW}"`);
    expect(html).toContain('data-testid="copy-to-flow-turn-off"');
  });

  it('shows every issue and the publish problems, never hiding one', () => {
    const html = render(result({
      issues: [{ code: 'webhookSecretHeader', subject: 'send_webhook', node_key: 'step_2', detail: 'Authorization' },
        { code: 'triggerUnavailable', subject: 'time_based' }],
      publish_issues: [{ severity: 'error', message: 'x' }, { severity: 'error', message: 'y' }, { severity: 'warning', message: 'z' }],
    }));
    expect(html).toContain('The header “Authorization” looks like a secret');
    expect(html).toContain('has no flow trigger here yet');
    expect(html).toContain('2 problems keep the draft from going live');
  });

  it('offers no Turn off to a caller who cannot switch the rule, or once it is off', () => {
    expect(render(result(), { canTurnOff: false })).not.toContain('copy-to-flow-turn-off');
    const off = render(result(), { ruleOn: false });
    expect(off).not.toContain('copy-to-flow-turn-off');
    expect(off).toContain('The rule is off.');
  });
});
