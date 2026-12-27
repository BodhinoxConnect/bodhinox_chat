'use client';

// The Calling agent page of the left menu: one way in to the AI phone call screens, which live on the AI, call history and
// settings pages, with the numbers of the last 30 days (ca2-e). Each of those pages checks access itself.
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { CalendarCheck, ChevronRight, ListChecks, PhoneCall, Settings, Sparkles } from 'lucide-react';

import { voiceCallsShown } from '@/components/calls/call-history/call-api';
import { PageHeader } from '@/components/ui/page-header';
import { useAreaAccess } from '@/hooks/use-area';
import { useCan } from '@/hooks/use-can';
import { useWorkspaceChannels } from '@/hooks/use-workspace-channels';
import type { WalletView } from '@/lib/voice/wallet/view';
import { VoiceStats } from './voice-stats';
import { useWallet, WalletWarning } from './wallet-warning';

const LINKS = [
  { id: 'agents', href: '/agents?tab=agents', icon: Sparkles },
  { id: 'calls', href: '/inbox/calls', icon: PhoneCall },
  { id: 'captures', href: '/calling-agent/captures', icon: ListChecks },
  { id: 'check', href: '/calling-agent/check', icon: CalendarCheck },
  { id: 'settings', href: '/settings?tab=voice', icon: Settings },
] as const;

/** `captures`: contact fields are read from calls (VOICE_CAPTURE_ENABLED), so there is a list of the waiting ones. `checks`: the weekly check sheet (VOICE_LINES_ENABLED). */
export function CallingHome({ captures, checks }: { captures: boolean; checks: boolean }) {
  const { data: channels } = useWorkspaceChannels();
  const isAdmin = useCan('edit-settings', 'calls');
  // The list and the sheet are for agents and up, as their routes are; the list also needs View on contacts.
  const mayDecide = useCan('send-messages', 'calls');
  // For who manages billing; the route also checks the permission.
  const wallet = useWallet(useCan('edit-settings', 'billing'));
  const { isOpen } = useAreaAccess();
  if (!channels) return null;
  if (!voiceCallsShown(channels)) notFound();
  return <CallingLinks isAdmin={isAdmin} captures={captures && mayDecide && isOpen('/contacts')} checks={checks && mayDecide} stats={mayDecide} wallet={wallet} isOpen={isOpen} />;
}

/** The phone lines and settings are shown to admins only, as in Settings. A page closed by a custom role is left out. */
export function CallingLinks({ isAdmin, captures, checks, stats, wallet, isOpen }: {
  isAdmin: boolean; captures: boolean; checks: boolean; stats: boolean; wallet: Pick<WalletView, 'level' | 'limit'> | null; isOpen: (href: string) => boolean;
}) {
  const t = useTranslations('Voice.home');
  return (
    <div className="mx-auto w-full max-w-3xl space-y-6" data-support-area="calling-agent.page">
      <PageHeader title={t('title')} />
      <WalletWarning wallet={wallet} link />
      {stats && <VoiceStats isAdmin={isAdmin} />}
      <ul className="border-border/60 bg-card divide-border/60 divide-y overflow-hidden rounded-2xl border">
        {LINKS.filter((link) => (isAdmin || link.id !== 'settings') && (captures || link.id !== 'captures') && (checks || link.id !== 'check') && isOpen(link.href)).map(({ id, href, icon: Icon }) => (
          <li key={id}>
            <Link href={href} data-calling-link={id}
              className="hover:bg-muted/50 focus-visible:outline-primary flex min-h-16 items-center gap-4 px-4 py-3 transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2">
              <Icon aria-hidden className="text-muted-foreground size-5 shrink-0" />
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-medium">{t(`${id}.title`)}</span>
                <span className="text-muted-foreground block text-sm">{t(`${id}.body`)}</span>
              </span>
              <ChevronRight aria-hidden className="text-muted-foreground size-4 shrink-0 rtl:rotate-180" />
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}
