// The one page the phone app opens in the phone's browser. Opening it changes nothing (link previews open links): the
// button spends the code. An unknown, used or expired code, and the switch being off, all look the same.
import { cookies } from 'next/headers';
import { HandoffEnded } from '@/components/mobile/handoff-ended';
import { MetaAdsHandoff } from '@/components/mobile/meta-ads-handoff';
import { WhatsAppHandoff } from '@/components/mobile/whatsapp-handoff';
import { metaAdsStatus } from '@/lib/meta-ads/config';
import { handoffCookieName, readHandoffPage } from '@/lib/mobile/handoff';
import { coexistenceEnabled } from '@/lib/whatsapp/coexistence-sync';
import { embeddedSignupPublicConfig } from '@/lib/whatsapp/embedded-signup';
import { embeddedSignupConfigured } from '@/lib/whatsapp/embedded-signup-connect';

export const dynamic = 'force-dynamic';

export default async function HandoffPage({ params }: { params: Promise<{ code: string }> }) {
  const { code } = await params;
  const handoff = await readHandoffPage(code, (await cookies()).get(handoffCookieName('page'))?.value);
  if (!handoff) return <HandoffEnded />;
  const shown = { code, workspace: handoff.workspace, requestedBy: handoff.requestedBy, csrf: handoff.csrf };
  const ads = metaAdsStatus(), signup = embeddedSignupPublicConfig();
  if (handoff.purpose === 'meta_ads' && ads.enabled) return <MetaAdsHandoff {...shown} appId={ads.appId} loginConfigId={ads.loginConfigId} />;
  if (handoff.purpose === 'whatsapp_signup' && signup && embeddedSignupConfigured())
    return <WhatsAppHandoff {...shown} appId={signup.appId} configId={signup.configId} coexistence={coexistenceEnabled()} />;
  return <HandoffEnded />;
}
