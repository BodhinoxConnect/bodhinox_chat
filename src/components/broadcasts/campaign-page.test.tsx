// Which cards the campaign page shows for a campaign of each channel: only a WhatsApp campaign has template buttons.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ row: {} as Record<string, unknown> }));
vi.mock('react', async (original) => (await import('@/test/hook-runner')).withRunner(await original()));
vi.mock('next-intl', () => {
  const t = Object.assign((key: string) => key, { has: () => true, rich: (key: string) => key });
  return { useTranslations: () => t, useLocale: () => 'en' };
});
vi.mock('next/navigation', () => ({ useParams: () => ({ id: 'c1' }), useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));
vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn(async () => ({ ok: false })) }));
vi.mock('@/hooks/use-can', () => ({ useCan: () => true }));
vi.mock('@/hooks/use-feature', () => ({ useFeature: () => true }));
vi.mock('@/hooks/use-workspace-time', () => ({ useWorkspaceTime: () => ({ timeZone: 'Asia/Kolkata', formatDate: String }) }));
vi.mock('@/hooks/use-send-guard', () => ({ useSendGuard: () => null }));
vi.mock('@/lib/billing/client', async (original) => ({ ...(await original<object>()), usePlan: () => null }));
vi.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => vi.fn() }));
vi.mock('@/components/settings/numbers/use-whatsapp-numbers', () => ({ useWhatsAppNumbers: () => ({ numbers: [] }), numberLabel: () => '' }));
vi.mock('@/components/broadcasts/ab-results-card', () => ({ useAbResults: () => null, AbResultsCard: () => null }));
vi.mock('@/components/broadcasts/campaign-sales', () => ({ useCampaignSales: () => ({}), revenueText: () => '' }));
vi.mock('@/components/broadcasts/campaign-organise', () => ({ useCampaignLabels: () => ({ by_campaign: {}, labels: [] }), CampaignLabelChips: () => null }));
vi.mock('@/components/broadcasts/broadcast-actions', () => ({ useBroadcastActions: () => ({ dialogs: null }), primaryAction: () => null, BroadcastActionsMenu: () => null, useRefusalText: () => () => null }));
vi.mock('@/lib/data/client', () => ({ createClient: () => ({ from: (table: string) => {
  const answer = { data: table === 'broadcasts' ? h.row : [], error: null, count: 0 };
  const query: Record<string, unknown> = { single: async () => answer, maybeSingle: async () => answer, then: (done: (v: unknown) => void) => Promise.resolve(answer).then(done) };
  for (const name of ['select', 'eq', 'in', 'order', 'limit']) query[name] = () => query;
  return query;
} }) }));

import Page from '@/app/(dashboard)/broadcasts/[id]/page';
import { elements, find } from '@/test/drawn';
import { mount } from '@/test/hook-runner';

const drawn = async (channel: string) => {
  h.row = { id: 'c1', name: 'Sale', channel, kind: 'standard', status: 'sent', template_name: '', template_variables: {}, total_recipients: 2, sent_count: 2,
    delivered_count: 2, read_count: 0, replied_count: 0, failed_count: 0, tracked_url: null, created_at: '2026-12-31T00:00:00Z' };
  const page = mount(Page);
  await page.settle();
  const all = elements(page.result());
  page.unmount();
  return all;
};

describe('campaign page by channel', () => {
  beforeEach(() => { vi.stubGlobal('window', { location: { origin: 'https://app.example' } }); });

  it('shows clicks per button for a WhatsApp campaign only', async () => {
    const shown: Record<string, unknown> = {};
    for (const channel of ['whatsapp', 'instagram', 'sms']) {
      const all = await drawn(channel);
      // The page itself is there, so a missing card is not a page that failed to load.
      expect(all.find((e) => e.props['data-support-area'] === 'campaigns.broadcast-detail.funnel'), channel).toBeTruthy();
      shown[channel] = find(all, 'ButtonClicksCard')?.props.broadcastId ?? null;
    }
    expect(shown).toEqual({ whatsapp: 'c1', instagram: null, sms: null });
  });
});
