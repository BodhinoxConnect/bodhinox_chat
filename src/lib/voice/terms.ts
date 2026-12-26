/**
 * ca3-d1: the AI calling terms of a workspace. Its owner accepts them once per version; without that, a customer's line is not activated (lines.ts).
 * A line that is active already goes on when a new version comes. Server only. Reading and accepting run as the app role inside withTenant, so the
 * database checks the workspace and the role once more; the routes have checked the switch, the live role and voice.settings.
 */
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { audit, VoiceSettingsError, type SettingsMember } from './settings';
import { callingTermsText } from './terms-text';

/** As the database takes it. */
const VERSION = /^[A-Za-z0-9._-]{1,40}$/;

/** VOICE_TERMS_VERSION, on web and worker. Null, so nobody can accept and no customer's line goes live: unset, mistyped, or no text to read. */
export function voiceTermsVersion(env: Record<string, string | undefined> = process.env): string | null {
  const version = env.VOICE_TERMS_VERSION?.trim() ?? '';
  return VERSION.test(version) && callingTermsText() !== null ? version : null;
}

export interface VoiceTermsView {
  /** Null while there is nothing to accept. */
  version: string | null;
  /** When an owner accepted this version. Null: not yet. */
  accepted_at: string | null;
}

async function view(tx: TenantTransaction, accountId: string, version: string | null): Promise<VoiceTermsView> {
  const [row] = version === null ? [] : await tx.$queryRaw<{ accepted_at: Date }[]>`
    SELECT accepted_at FROM voice_terms_acceptances WHERE account_id = ${accountId}::uuid AND version = ${version}`;
  return { version, accepted_at: row?.accepted_at.toISOString() ?? null };
}

export const getVoiceTerms = (ctx: SettingsMember): Promise<VoiceTermsView> => withTenant(ctx, (tx) => view(tx, ctx.accountId, voiceTermsVersion()));

/** `terms_changed`: this is not the version that counts now. Accepting twice changes nothing: the first owner and time stay. */
export const acceptVoiceTerms = (ctx: SettingsMember, version: string): Promise<VoiceTermsView> => withTenant(ctx, async (tx) => {
  if (version !== voiceTermsVersion()) throw new VoiceSettingsError('terms_changed');
  // account_id is the database's default.
  const added = await tx.$executeRaw`INSERT INTO voice_terms_acceptances(version, accepted_by) VALUES(${version}, ${ctx.userId}::uuid) ON CONFLICT DO NOTHING`;
  if (added) await audit(tx, ctx, 'voice.terms.accepted', null, { version });
  return view(tx, ctx.accountId, version);
});

/** Why a customer's line may not go live. For the worker, which may only read who accepted. */
export async function voiceTermsRefusal(tx: TenantTransaction, accountId: string): Promise<'terms_not_ready' | 'terms_not_accepted' | null> {
  const { version, accepted_at } = await view(tx, accountId, voiceTermsVersion());
  return version === null ? 'terms_not_ready' : accepted_at === null ? 'terms_not_accepted' : null;
}
