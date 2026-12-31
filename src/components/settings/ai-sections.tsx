'use client';

// Settings > Khaga AI: the four set-once AI pages that used to sit under More on the Khaga AI page.
// AI setup and AI channels are readable by every member (their forms are read-only below admin);
// AI behaviour and AI usage are for admins and owners (the settings page hides them, the APIs refuse).

import { useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';

import { AiUsageCard } from '@/components/agents/ai-usage';
import { WhereAiAnswers } from '@/components/ai/channels/where-ai-answers';
import { FeaturesPanel } from '@/components/ai/features/features-panel';
import { KnowledgePanel } from '@/components/ai/knowledge';
import { AgentSetupWizard } from '@/components/ai/setup-wizard';
import { AiConfig } from './ai-config';
import { AiQuality } from './ai-quality';
import { SettingsAdvanced } from './settings-row';
import { SettingsPanelHead } from './settings-panel-head';

/** The provider (own key or Bodhinox AI), then the business profile wizard. */
export function AiSetupSection({ canEdit }: { canEdit: boolean }) {
  const t = useTranslations('Settings');
  const tWizard = useTranslations('AgentSetup');
  const router = useRouter();
  const providerRef = useRef<HTMLDivElement>(null);
  return (
    <div data-support-area="khaga-ai.setup">
      <SettingsPanelHead title={t('sections.ai-setup')} />
      <div className="space-y-6">
        <div ref={providerRef} className="scroll-mt-16" data-support-area="khaga-ai.setup.provider">
          <AiConfig />
        </div>
        {/* The guided business profile: gone through once, so it stays folded below the provider. */}
        <SettingsAdvanced title={tWizard('title')} hint={tWizard('description')}>
        <AgentSetupWizard
          canEdit={canEdit}
          knowledgeSlot={<KnowledgePanel canEdit={canEdit} />}
          onOpenKnowledge={() => router.push('/agents?tab=knowledge')}
          onOpenProvider={() => providerRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
          onFinished={() => router.push('/agents')}
        />
        </SettingsAdvanced>
      </div>
    </div>
  );
}

/** The assistant switches, token budget, holding message and Instagram goals, then how suggested replies did. */
export function AiBehaviourSection({ onOpenSetup }: { onOpenSetup: () => void }) {
  const t = useTranslations('Settings');
  return (
    <div data-support-area="settings.ai">
      <SettingsPanelHead title={t('sections.ai')} />
      <div className="space-y-10">
        <div data-support-area="khaga-ai.setup.helpers"><FeaturesPanel onOpenSetup={onOpenSetup} /></div>
        <AiQuality />
      </div>
    </div>
  );
}

/** Where the AI answers: one row per number, Instagram account and, while Messenger automation is on, Facebook Page (the agent editor shows the same list). */
export function AiChannelsSection({ onOpenSetup }: { onOpenSetup: () => void }) {
  const t = useTranslations('Settings');
  const tw = useTranslations('AiStudio.where');
  const [messenger, setMessenger] = useState(false);
  return (
    <div data-support-area="khaga-ai.channels">
      <SettingsPanelHead title={t('sections.ai-channels')} />
      <div className="space-y-4">
        <p className="px-4 text-[13px] text-muted-foreground">{tw(messenger ? 'messenger.intro' : 'intro')}</p>
        <WhereAiAnswers onOpenSetup={onOpenSetup} onChange={(view) => setMessenger(!!view.messenger)} />
      </div>
    </div>
  );
}

/** What the AI used this month. */
export function AiUsageSection() {
  const t = useTranslations('Settings');
  return (
    <div data-support-area="khaga-ai.usage">
      <SettingsPanelHead title={t('sections.ai-usage')} />
      <AiUsageCard />
    </div>
  );
}
