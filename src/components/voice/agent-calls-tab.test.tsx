// ca1-e the "Phone calls" tab of the agent editor: when it exists, that it stays outside the general form, and its fields.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ data: null as unknown, mayCall: true }));
vi.mock('next-intl', () => ({
  useTranslations: (ns: string) => (key: string, values?: object) => `${ns}.${key}${values ? JSON.stringify(values).replaceAll('"', '') : ''}`,
}));
vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
vi.mock('@/hooks/use-can', () => ({ useCan: (_action: string, area?: string) => area === 'calls' && h.mayCall }));
vi.mock('@/hooks/use-workspace-channels', () => ({ useWorkspaceChannels: () => ({ data: h.data }) }));
vi.mock('./test-call-panel', () => ({ TestCallPanel: () => <div data-test-call-panel /> }));
vi.mock('@/components/ai/channels/where-ai-answers', () => ({ WhereAiAnswers: () => null }));
vi.mock('@/components/ai/agents/agent-assets', () => ({ AgentAssets: () => null }));
vi.mock('@/components/ui/sheet', () => {
  const pass = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
  return { Sheet: pass, SheetContent: pass, SheetDescription: pass, SheetFooter: pass, SheetHeader: pass, SheetTitle: pass };
});

import { AgentDialog } from '@/components/ai/agents/agent-dialog';
import type { AgentView } from '@/components/ai/agents/agent-view';
import type { VoiceProfile, VoiceProfilePage } from '@/lib/voice/settings';
import { AgentCallsButton, AgentCallsForm, withLanguage } from './agent-calls-tab';

const AGENT = {
  id: '33333333-3333-4333-8333-333333333333', name: 'Mira', role: 'general', instructions: 'Help', tone: null, handoff_rules: {}, channels: ['whatsapp'],
  hours: { mode: 'always', from: null, to: null }, instagram_quick_replies: [], enabled: true, is_default: false, position: 0,
} as unknown as AgentView;
const dialog = (agent: AgentView | null = AGENT) =>
  renderToStaticMarkup(<AgentDialog open agent={agent} takenNames={[]} onOpenChange={() => {}} onSaved={() => {}} />);

const profile: VoiceProfile = {
  enabled: true, language: 'hi-IN', switch_languages: ['en-IN'], voice_name: 'some-voice', speed: 1, formality: 'polite', greeting: 'Namaste', max_call_seconds: null,
};
const page = (change: Partial<VoiceProfilePage> = {}): VoiceProfilePage => ({
  profile, can_edit: true, workspace: { enabled: true, default_max_call_seconds: 240 }, has_line: true,
  openers: { 'hi-IN': 'HI Asha Clinic', 'en-IN': 'EN Asha Clinic', 'te-IN': 'TE Asha Clinic' }, ...change,
});
const form = (change?: Partial<VoiceProfilePage>) => renderToStaticMarkup(<AgentCallsForm agentId={AGENT.id} initial={page(change)} />);

beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_VOICE_AGENT_ENABLED', 'true');
  h.data = { voice: { available: true } };
  h.mayCall = true;
});
afterEach(() => vi.unstubAllEnvs());

describe('the tabs of the agent editor', () => {
  it('show for a saved agent of a workspace with the plan feature, beside and never inside the general form', () => {
    const html = dialog();
    expect(html).toContain('role="tablist"');
    expect(html).toContain('id="agent-name"');
    const start = html.indexOf('<form'), end = html.indexOf('</form>');
    expect(html.slice(start, end)).not.toContain('khaga-ai.agents.calls');
    expect(html.indexOf('khaga-ai.agents.calls')).toBeGreaterThan(end);
  });

  it('are absent for a new agent, the unsaved default agent, without the plan, and while that is unknown', () => {
    const none = (html: string) => { expect(html).not.toContain('role="tablist"'); expect(html).toContain('id="agent-name"'); };
    none(dialog(null));
    none(dialog({ ...AGENT, id: 'legacy', synthetic: true }));
    for (const data of [null, {}, { voice: { available: false } }]) { h.data = data; none(dialog()); }
  });

  it('take the sections into the form only when they show; without the plan these stay in the header', () => {
    const sections = 'editor.sections.label', tabs = 'data-slot="tabs-content"';
    expect(dialog().indexOf(sections)).toBeGreaterThan(dialog().indexOf(tabs));
    h.data = { voice: { available: false } };
    expect(dialog().indexOf(sections)).toBeGreaterThan(-1);
    expect(dialog().indexOf(sections)).toBeLessThan(dialog().indexOf(tabs));
  });

  it('leave the sheet exactly as it was while the build switch is off', () => {
    vi.stubEnv('NEXT_PUBLIC_VOICE_AGENT_ENABLED', '');
    const html = dialog();
    expect(html).not.toContain('data-slot="tabs');
    expect(html).toContain('id="agent-name"');
  });
});

describe('the way in for a member who cannot open the editor', () => {
  const button = (agent: AgentView = AGENT) => renderToStaticMarkup(<AgentCallsButton agent={agent} />);
  it('is there under the same conditions as the tab', () => {
    expect(button()).toContain('data-agent-calls-open');
    expect(button({ ...AGENT, id: 'legacy', synthetic: true })).toBe('');
    for (const data of [null, {}, { voice: { available: false } }]) { h.data = data; expect(button()).toBe(''); }
    h.data = { voice: { available: true } };
    vi.stubEnv('NEXT_PUBLIC_VOICE_AGENT_ENABLED', '');
    expect(button()).toBe('');
  });
  it('is absent, as the tab is, for a custom role that may not use calls', () => {
    h.mayCall = false;
    expect(button()).toBe('');
    expect(dialog()).not.toContain('role="tablist"');
  });
});

describe('the phone call settings of an agent', () => {
  it('clears the voice and the switch language when the main language changes', () => {
    expect(withLanguage(profile, 'en-IN')).toEqual({ ...profile, language: 'en-IN', voice_name: null, switch_languages: [] });
    expect(withLanguage(profile, 'te-IN')).toMatchObject({ language: 'te-IN', voice_name: null, switch_languages: ['en-IN'] });
    expect(withLanguage(profile, 'hi-IN')).toBe(profile);
  });

  it('shows the fixed first sentence of the main language above the greeting, and the test call', () => {
    const html = form();
    expect(html).toContain('HI Asha Clinic');
    expect(html).not.toContain('EN Asha Clinic');
    expect(html.indexOf('HI Asha Clinic')).toBeLessThan(html.indexOf('id="agent-calls-greeting"'));
    expect(html).toContain('data-test-call-panel');
    expect(html).toContain('workspaceMinutes{count:4}');
  });

  it('warns when the workspace is off or no line uses the agent', () => {
    expect(form()).not.toContain('data-agent-calls-warning');
    expect(form({ has_line: false })).toContain('Voice.agentCalls.noLine');
    expect(form({ workspace: { enabled: false, default_max_call_seconds: 300 } })).toContain('Voice.agentCalls.workspaceOff');
  });

  it('shows the values without a Save button to a member who may not change them', () => {
    const html = form({ can_edit: false });
    expect(html).toContain('Namaste');
    expect(html).toContain('Voice.agentCalls.readOnly');
    expect(html).not.toContain('data-agent-calls-save');
    expect(html).toContain('data-test-call-panel');
    // Settings is for those who may change them.
    expect(form({ can_edit: false, has_line: false })).not.toContain('/settings?tab=voice');
    expect(form({ has_line: false })).toContain('/settings?tab=voice');
    expect(html.match(/<textarea[^>]*>/)?.[0]).toContain('disabled=""');
    expect(form()).toContain('data-agent-calls-save');
  });
});
