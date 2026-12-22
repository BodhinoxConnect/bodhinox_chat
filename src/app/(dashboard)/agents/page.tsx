'use client';
import { authFetch } from "@/lib/auth/client";

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { BookOpen, Plus, Settings2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { PageHeader } from '@/components/ui/page-header';
import { PillTabs } from '@/components/broadcasts/campaign-ui';
import { AiUsageCard } from '@/components/agents/ai-usage';
import { AiActivity } from '@/components/agents/ai-activity';
import { AiConfig } from '@/components/settings/ai-config';
import { KnowledgePanel } from '@/components/ai/knowledge';
import { AgentSetupWizard } from '@/components/ai/setup-wizard';
import { AgentLearnings } from '@/components/ai/learnings';
import { AgentsPanel } from '@/components/ai/agents/agents-panel';
import { WhereAiAnswers } from '@/components/ai/channels/where-ai-answers';
import { FeaturesPanel } from '@/components/ai/features/features-panel';
import { QualityPanel } from '@/components/ai/quality/quality-panel';
import { useAuth } from '@/hooks/use-auth';
import { canEditSettings, canSendMessages } from '@/lib/auth/roles';
import {
  MAIN_AGENT_TABS, MORE_AGENT_TABS, requestedTab, visibleAgentTabs, type AgentTab,
} from '@/components/agents/agent-tabs';
import { KhagaMini } from '@/components/ai/alive/khaga-mini';
import { AiSkillsPreview } from '@/components/agents/preview/ai-preview';

type Tab = AgentTab;

/**
 * The Khaga AI page: Agents, Knowledge and Activity in the row; More holds
 * Behaviour (the assistant helpers), Quality, Learnings, Usage, Channels and
 * Setup (the provider, then the business profile wizard). Tabs a role cannot
 * use are left out. ?tab= links open their tab; first-time admins land on
 * Agents with a short card that leads to Setup. "Add agent" is the one main
 * button on every tab.
 */
export default function AgentsPage() {
  const t = useTranslations('AiStudio');
  const { accountRole } = useAuth();
  const canEdit = accountRole ? canEditSettings(accountRole) : false;
  const canSend = accountRole ? canSendMessages(accountRole) : false;
  const visible = visibleAgentTabs(accountRole);
  const [tab, setTab] = useState<Tab>('agents');
  const [decided, setDecided] = useState(false);
  const [configured, setConfigured] = useState(true);
  // The AI is on: the small Khaga by the title is awake.
  const [awake, setAwake] = useState(false);
  const [newAgent, setNewAgent] = useState<object | null>(null);
  const [addSource, setAddSource] = useState<{ preset?: string } | null>(null);
  const providerRef = useRef<HTMLDivElement>(null);

  const loadConfigured = useCallback(async () => {
    const res = await authFetch('/api/ai/config');
    const data = await res.json().catch(() => ({}));
    setAwake(!!data?.configured && data.is_active === true);
    return !!data?.configured;
  }, []);

  // A link can open a tab directly (/agents?tab=features); otherwise land on Agents,
  // which shows the setup card until the AI is set up.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const ready = await loadConfigured();
        if (!cancelled) setConfigured(ready);
      } catch {
        if (!cancelled) setConfigured(false);
      } finally {
        if (!cancelled) {
          setTab(requestedTab(new URLSearchParams(window.location.search).get('tab')) ?? 'agents');
          setDecided(true);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [loadConfigured]);

  // A pill clears any pending "add" request, so a panel opened later does not reopen its dialog.
  const openTab = (next: Tab) => {
    setNewAgent(null);
    setAddSource(null);
    setTab(next);
    // The main switch is on the Agents tab: ask again on the way out.
    if (next !== 'agents') void loadConfigured().catch(() => undefined);
  };
  const addAgent = () => { setTab('agents'); setNewAgent({}); };
  const addKnowledge = (preset?: string) => { setTab('knowledge'); setAddSource(preset ? { preset } : {}); };
  const finishSetup = () => {
    openTab('agents');
    loadConfigured().then(setConfigured, () => undefined);
  };

  // A tab this role cannot see (an old link) falls back to the agent list.
  const current = visible.includes(tab) ? tab : 'agents';
  const pill = (value: Tab) => ({ value, label: t(`tabs.${value}`) });

  return (
    <div className="mx-auto max-w-6xl min-w-0" data-support-area="khaga-ai.page">
      <PageHeader
        className="mb-0"
        // On Agents the big Khaga is on the page itself; the other sections keep a small one by the title.
        leading={decided && current !== 'agents' ? <KhagaMini state={awake ? 'idle' : 'asleep'} className="me-1" /> : undefined}
        title={t('title')}
        subtitle={t('description')}
        primaryAction={decided && canEdit ? (
          <Button type="button" className="min-h-11 sm:min-h-8" onClick={addAgent}><Plus aria-hidden />{t('newAgent')}</Button>
        ) : undefined}
        moreActions={decided && canEdit ? [{ label: t('addSource'), icon: BookOpen, onSelect: () => addKnowledge() }] : undefined}
      />

      {decided && (
        <div className="mt-5 flex flex-col gap-5">
          <PillTabs<Tab>
            aria-label={t('sectionsLabel')}
            value={current}
            onValueChange={openTab}
            options={MAIN_AGENT_TABS.filter((value) => visible.includes(value)).map(pill)}
            more={MORE_AGENT_TABS.filter((value) => visible.includes(value)).map(pill)}
          />

          {current === 'agents' && (
            <div data-support-area="khaga-ai.agents">
              {/* First visit: a short card that leads to Setup (admins). */}
              {!configured && canEdit && (
                <section aria-labelledby="ai-setup-card-title" className="mb-5 flex flex-wrap items-center gap-x-4 gap-y-3 rounded-xl border border-border bg-card p-4" data-support-area="khaga-ai.agents.setup-card">
                  <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary"><Settings2 className="size-4" aria-hidden /></span>
                  <div className="min-w-0 flex-1 basis-56">
                    <h2 id="ai-setup-card-title" className="text-headline font-semibold">{t('setupCard.title')}</h2>
                    <p className="text-subhead text-muted-foreground">{t('setupCard.body')}</p>
                  </div>
                  <Button type="button" variant="outline" className="min-h-11 sm:min-h-8" onClick={() => openTab('setup')}>{t('setupCard.action')}</Button>
                </section>
              )}
              <AgentsPanel canEdit={canEdit} canTest={canSend} newRequest={newAgent} onOpenSetup={() => openTab('setup')} onOpenTab={openTab} />
              {/* P4 UI preview: more things the agent can do (not saved yet); each card carries the Preview pill. */}
              <div className="mt-6"><AiSkillsPreview /></div>
            </div>
          )}

          {current === 'knowledge' && (
            <div data-support-area="khaga-ai.knowledge">
              {/* Websites, sitemaps, files, Q&A and text with sync status, plus "Ask the knowledge base".
                  "Reindex all" (a repair action) is under the panel's More menu. */}
              <KnowledgePanel canEdit={canEdit} canAsk={canSend} addRequest={addSource} />
            </div>
          )}

          {/* The activity log: what the AI did, one record at a time (admins: it holds customer text). */}
          {current === 'activity' && (
            <section aria-label={t('activityLog')} data-support-area="khaga-ai.activity">
              <AiActivity />
            </section>
          )}

          {/* Behaviour: the assistant switches, the token budget and the Instagram goals (admins). */}
          {current === 'features' && (
            <section aria-label={t('tabs.features')} data-support-area="khaga-ai.setup.helpers">
              <FeaturesPanel onOpenSetup={() => openTab('setup')} />
            </section>
          )}

          {current === 'quality' && (
            <section aria-label={t('tabs.quality')} data-support-area="khaga-ai.quality">
              <QualityPanel onWriteAnswer={canEdit ? (question) => addKnowledge(question) : undefined} />
            </section>
          )}

          {current === 'learnings' && (
            <section aria-label={t('tabs.learnings')} data-support-area="khaga-ai.learnings">
              <AgentLearnings canPromote={canEdit} />
            </section>
          )}

          {/* What the AI used this month (admins: the usage log's read policy). */}
          {current === 'usage' && (
            <div data-support-area="khaga-ai.usage">
              <AiUsageCard />
            </div>
          )}

          {/* Where the AI answers: one row per number and Instagram account (the agent editor shows the same list). */}
          {current === 'channels' && (
            <div className="space-y-3" data-support-area="khaga-ai.channels">
              <div className="px-4">
                <h2 className="text-headline font-semibold">{t('where.title')}</h2>
                <p className="text-subhead text-muted-foreground">{t('where.intro')}</p>
              </div>
              <WhereAiAnswers onOpenSetup={() => openTab('setup')} />
            </div>
          )}

          {current === 'setup' && (
            <div className="space-y-6" data-support-area="khaga-ai.setup">
              {/* Step 1: connect the provider (provider, key, Test connection), then replies; model ids, base URL,
                  embeddings key and limits are under Advanced. */}
              <div ref={providerRef} className="scroll-mt-4" data-support-area="khaga-ai.setup.provider">
                <AiConfig />
              </div>
              <AgentSetupWizard
                canEdit={canEdit}
                knowledgeSlot={<KnowledgePanel canEdit={canEdit} />}
                onOpenKnowledge={() => openTab('knowledge')}
                onOpenProvider={() => providerRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
                onFinished={finishSetup}
              />
            </div>
          )}
        </div>
      )}
    </div>
  );
}
