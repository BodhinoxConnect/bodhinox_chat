// Where the sign-in of an integration ends (src/lib/mobile/handoff-callback.ts): one sentence and nothing to press. The
// address only picks one of the fixed texts; the app reads what really happened from the server.
import { useTranslations } from 'next-intl';
import { HandoffEnded } from '@/components/mobile/handoff-ended';
import { HANDOFF_RESULTS, mobileHandoffEnabled, type HandoffNote, type HandoffResult } from '@/lib/mobile/config';

export const dynamic = 'force-dynamic';

export default async function HandoffDonePage({ searchParams }: { searchParams: Promise<{ result?: string | string[]; note?: string | string[] }> }) {
  const { result, note } = await searchParams;
  const known = result === undefined ? null : HANDOFF_RESULTS.find((name) => name === result) ?? 'notFinished';
  return !mobileHandoffEnabled() || known === 'ended' ? <HandoffEnded /> : <Outcome result={known} note={note === 'app_left' || note === 'cancel_not_allowed' ? note : null} />;
}

function Outcome({ result, note }: { result: Exclude<HandoffResult, 'ended'> | null; note: HandoffNote | null }) {
  const t = useTranslations('MobileHandoff');
  return (
    <>
      <h1 role="status" className="text-lg font-semibold">{t(result ? `integration.errors.${result}` : 'done')}</h1>
      {note ? <Note note={note} /> : null}
    </>
  );
}

/** The words of the website's Shopify card. */
function Note({ note }: { note: HandoffNote }) {
  const t = useTranslations('Settings.shopify');
  return <p className="text-sm">{t(note === 'app_left' ? 'appLeft' : 'outcomes.cancel_not_allowed')}</p>;
}
