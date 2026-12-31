// The one page the phone app opens in the phone's browser. Opening it changes nothing (link previews open links): the
// button spends the code. An unknown, used or expired code, and the switch being off, all look the same.
import { cookies } from 'next/headers';
import { HandoffEnded } from '@/components/mobile/handoff-ended';
import { MetaAdsHandoff } from '@/components/mobile/meta-ads-handoff';
import { metaAdsStatus } from '@/lib/meta-ads/config';
import { handoffCookieName, readHandoffPage } from '@/lib/mobile/handoff';

export const dynamic = 'force-dynamic';

export default async function HandoffPage({ params }: { params: Promise<{ code: string }> }) {
  const { code } = await params;
  const handoff = await readHandoffPage(code, (await cookies()).get(handoffCookieName('page'))?.value);
  const ads = metaAdsStatus();
  if (handoff?.purpose !== 'meta_ads' || !ads.enabled) return <HandoffEnded />;
  return <MetaAdsHandoff code={code} workspace={handoff.workspace} requestedBy={handoff.requestedBy} csrf={handoff.csrf}
    appId={ads.appId} loginConfigId={ads.loginConfigId} />;
}
