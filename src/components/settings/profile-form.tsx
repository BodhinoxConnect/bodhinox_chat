'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { Camera, CircleAlert, Mail, SlidersHorizontal, Trash2, Upload, UserRound } from 'lucide-react';

import { createClient } from '@/lib/data/client';
import { useAuth } from '@/hooks/use-auth';
import { useCan } from '@/hooks/use-can';
import { useCustomerName } from '@/hooks/use-customer-name';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { PasswordInput } from '@/components/ui/password-input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import { EmailCodeButton } from './email-code-button';
import { SettingsBlock, SettingsGroup, SettingsRow } from './settings-row';
import { useLocale, useTranslations } from 'next-intl';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { SettingsPanelHead } from './settings-panel-head';
import { AccentColorRow } from './appearance-panel';
import { CopyValue } from './numbers/number-summary-card';
import { SettingsHero } from './settings-hero';
import { CustomerNameGroup } from './customer-name-group';
import { MyChatLinks } from './my-chat-links';
import { PresenceRecordingNote } from './presence-recording';
import { useReloadWhenSaved, useSettingsDraft } from './settings-draft';
import { regionExample, regionLabel, type RegionFormat } from '@/lib/format/region';
import { useMfaState } from './privacy/step-up';
import { saveLocale, saveRegion, syncLocale } from '@/lib/i18n/locale-client';
import { APP_LOCALES, baseLocale, DAILY_ONLY_LOCALES, type AppLocale } from '@/lib/i18n/locales';

const MAX_AVATAR_BYTES = 2 * 1024 * 1024;
const ALLOWED_MIME = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

// The server performs the authoritative validation and verified email change.
/** The language menu's "use the workspace language" choice (null). */
const INHERIT = '__workspace__';
/** The round camera button on the photo (a 44px target on touch). */
const CAMERA =
  'absolute -end-1 -bottom-1 grid size-7 place-items-center rounded-full border-2 border-grouped-surface bg-foreground text-background transition-opacity outline-none hover:opacity-85 focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-50 pointer-coarse:size-11';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function ProfileForm() {
  const t = useTranslations('Settings.profile');
  const { user, profile, refreshProfile, accountRole, access } = useAuth();
  // A03 (235): without a name of their own customers see the first name of this profile.
  const { reload: reloadCustomerName } = useCustomerName(useCan('send-messages', 'chats'));
  const tRoles = useTranslations('Settings.roles');
  // The two-step code row shows only when two-step verification is on (as on Privacy & access).
  const mfa = useMfaState();
  const db = createClient();
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [pendingAvatar, setPendingAvatar] = useState<File | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [removeAvatar, setRemoveAvatar] = useState(false);
  const [saving, setSaving] = useState(false);
  const [emailChangePending, setEmailChangePending] = useState(false);
  const [pendingEmail, setPendingEmail] = useState('');
  const [currentPassword, setCurrentPassword] = useState('');
  const [mfaCode, setMfaCode] = useState('');
  // The member's own interface language (null follows the workspace default).
  const tSettings = useTranslations('SettingsRedesign');
  const tLang = useTranslations('SettingsRedesign.languages');
  const tProfile = useTranslations('SettingsRedesign.profile');
  const router = useRouter();
  const shownLocale = useLocale();
  const { formatWith } = useWorkspaceTime();
  const [language, setLanguage] = useState<AppLocale | null>(null);
  const [savedLanguage, setSavedLanguage] = useState<AppLocale | null>(null);
  const [workspaceLanguage, setWorkspaceLanguage] = useState<AppLocale | null>(null);
  const [available, setAvailable] = useState<readonly AppLocale[]>(APP_LOCALES);
  // The member's own region format (null follows the workspace's); no list while it is switched off.
  const [region, setRegion] = useState<RegionFormat | null>(null);
  const [savedRegion, setSavedRegion] = useState<RegionFormat | null>(null);
  const [workspaceRegion, setWorkspaceRegion] = useState<RegionFormat | null>(null);
  const [regions, setRegions] = useState<readonly RegionFormat[]>([]);
  const reloadWhenSaved = useReloadWhenSaved();
  useEffect(() => {
    let live = true;
    void syncLocale().then((state) => {
      if (!live || !state) return;
      setLanguage(state.language);
      setSavedLanguage(state.language);
      setWorkspaceLanguage(state.workspace_language);
      setAvailable(state.available ?? APP_LOCALES);
      setRegion(state.region_format ?? null);
      setSavedRegion(state.region_format ?? null);
      setWorkspaceRegion(state.workspace_region_format ?? null);
      setRegions(state.regions ?? []);
    });
    return () => { live = false; };
  }, []);
  const emailChanged =
    !!profile && email.trim().toLowerCase() !== profile.email.toLowerCase();

  // Seed form state once the profile loads.
  useEffect(() => {
    if (!profile) return;
    setFullName(profile.full_name ?? '');
    setEmail(profile.email ?? '');
  }, [profile]);

  // Cleanup object URLs to avoid leaks.
  useEffect(() => {
    return () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    };
  }, [previewUrl]);

  const profileDirty =
    !!profile &&
    (fullName.trim() !== (profile.full_name ?? '') ||
      email.trim().toLowerCase() !== (profile.email ?? '').toLowerCase() ||
      pendingAvatar !== null ||
      removeAvatar);
  const dirty = profileDirty || language !== savedLanguage || region !== savedRegion;

  const currentAvatar =
    previewUrl ?? (!removeAvatar ? (profile?.avatar_url ?? null) : null);

  const initial = (fullName || profile?.full_name || profile?.email || 'U')
    .charAt(0)
    .toUpperCase();

  const onPickFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = ''; // reset so the same file can be re-picked
    if (!file) return;

    if (!ALLOWED_MIME.has(file.type)) {
      toast.error(t('unsupportedImage'), {
        description: t('unsupportedImageDesc'),
      });
      return;
    }
    if (file.size > MAX_AVATAR_BYTES) {
      toast.error(t('imageTooLarge'), {
        description: t('imageTooLargeDesc'),
      });
      return;
    }

    if (previewUrl) URL.revokeObjectURL(previewUrl);
    setPendingAvatar(file);
    setPreviewUrl(URL.createObjectURL(file));
    setRemoveAvatar(false);
  };

  const onRemoveAvatar = () => {
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    setPendingAvatar(null);
    setPreviewUrl(null);
    setRemoveAvatar(true);
  };

  const onSubmit = async (e?: React.FormEvent): Promise<boolean> => {
    e?.preventDefault();
    if (!user || !profile) return false;
    if (language !== savedLanguage) {
      try {
        const state = await saveLocale(language);
        setSavedLanguage(state.language);
        if (!profileDirty && region === savedRegion) toast.success(t('profileSaved'));
        if (state.effective !== baseLocale(shownLocale)) router.refresh();
      } catch {
        toast.error(tProfile('languageFailed'));
        return false;
      }
    }
    if (region !== savedRegion) {
      try {
        const state = await saveRegion(region);
        setSavedRegion(state.region_format);
        if (!profileDirty) toast.success(t('profileSaved'));
        if (state.region_changed) reloadWhenSaved();
      } catch {
        toast.error(tProfile('regionFormatFailed'));
        return false;
      }
    }
    if (!profileDirty) return true;

    const trimmedName = fullName.trim();
    if (!trimmedName) {
      toast.error(t('nameRequired'));
      return false;
    }
    const trimmedEmail = email.trim();
    if (!EMAIL_RE.test(trimmedEmail)) {
      toast.error(t('invalidEmail'));
      return false;
    }
    if (emailChanged && !currentPassword) {
      toast.error('Enter your current password to change your email');
      return false;
    }

    setSaving(true);
    try {
      let nextAvatarUrl: string | null = profile.avatar_url ?? null;

      // Upload a newly-staged image, if any.
      if (pendingAvatar) {
        const ext = pendingAvatar.name.split('.').pop()?.toLowerCase() || 'png';
        const path = `${user.id}/avatar-${Date.now()}.${ext}`;
        const { error: uploadError } = await db.storage
          .from('avatars')
          .upload(path, pendingAvatar, {
            cacheControl: '3600',
            upsert: true,
            contentType: pendingAvatar.type,
          });
        if (uploadError) {
          throw new Error(t('uploadFailed', { message: uploadError.message }));
        }
        const {
          data: { publicUrl },
        } = db.storage.from('avatars').getPublicUrl(path);
        nextAvatarUrl = publicUrl;
      } else if (removeAvatar) {
        nextAvatarUrl = null;
      }

      if (trimmedName !== profile.full_name) {
        const result = await db.auth.updateUser({
          data: { full_name: trimmedName },
        });
        if (result.error) throw new Error(result.error.message);
      }
      // Persist the profile projection and avatar after the identity name update.
      const { error: updateError } = await db
        .from('profiles')
        .update({
          full_name: trimmedName,
          avatar_url: nextAvatarUrl,
        })
        .eq('user_id', user.id);
      if (updateError) {
        throw new Error(t('saveFailed', { message: updateError.message }));
      }

      // Reauthenticate, verify the new address, then atomically change identity/profile and revoke sessions.
      let emailSent = false;
      if (trimmedEmail.toLowerCase() !== profile.email.toLowerCase()) {
        const { error: emailError } = await db.auth.updateUser({
          email: trimmedEmail,
          currentPassword,
          mfaCode: mfaCode || undefined,
        });
        if (emailError) {
          // Partial success: name/avatar saved but email didn't.
          toast.success(t('profileSaved'));
          toast.error(t('emailChangeFailed', { message: emailError.message }));
          setSaving(false);
          await refreshProfile();
          reloadCustomerName();
          return false;
        }
        emailSent = true;
        setPendingEmail(trimmedEmail);
        setCurrentPassword('');
        setMfaCode('');
      }

      setEmailChangePending(emailSent);
      setPendingAvatar(null);
      setPreviewUrl(null);
      setRemoveAvatar(false);
      await refreshProfile();
      reloadCustomerName();

      toast.success(
        emailSent ? t('profileSavedEmailCheck') : t('profileSaved')
      );
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : t('unknownError');
      toast.error(msg);
      return false;
    } finally {
      setSaving(false);
    }
  };

  const discard = useCallback(() => {
    setFullName(profile?.full_name ?? '');
    setEmail(profile?.email ?? '');
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    setPendingAvatar(null);
    setPreviewUrl(null);
    setRemoveAvatar(false);
    setCurrentPassword('');
    setMfaCode('');
    setLanguage(savedLanguage);
    setRegion(savedRegion);
  }, [profile, previewUrl, savedLanguage, savedRegion]);

  // The page's Unsaved changes bar saves and discards this form.
  useSettingsDraft('profile', { dirty, saving, save: () => onSubmit(), discard });

  const joined = user?.created_at
    ? formatWith(user.created_at, { year: 'numeric', month: 'long', day: 'numeric' })
    : '—';
  const inheritLabel = workspaceLanguage
    ? tProfile('languageWorkspace', { language: tLang(workspaceLanguage) })
    : tProfile('languageDefault');
  const inheritRegionLabel = workspaceRegion
    ? tProfile('regionFormatWorkspace', { region: regionLabel(workspaceRegion, shownLocale) })
    : tProfile('regionFormatDefault');
  const shownRegion = region ?? workspaceRegion;

  return (
    <section data-support-area="settings.profile" className="animate-in fade-in-50 duration-200">
      <SettingsPanelHead title={t('title')} description={t('description')} />
      <form onSubmit={onSubmit} className="space-y-4">
        {/* Who you are: the photo with its camera button, name, workspace role and join date. */}
        <SettingsHero
          testId="profile-card"
          title={fullName || profile?.email || '—'}
          media={
            <>
              <Avatar size="lg" className="size-16 data-[size=lg]:size-16">
                {currentAvatar ? (
                  <AvatarImage src={currentAvatar} alt={fullName || t('avatarAlt')} />
                ) : null}
                <AvatarFallback className="bg-primary text-xl font-semibold text-primary-foreground">
                  {initial}
                </AvatarFallback>
              </Avatar>
              {currentAvatar ? (
                <DropdownMenu>
                  <DropdownMenuTrigger type="button" disabled={saving} aria-label={t('changePhoto')} className={CAMERA}>
                    <Camera className="size-4" aria-hidden />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="start" className="w-auto min-w-52">
                    <DropdownMenuItem className="min-h-11" onClick={() => fileInputRef.current?.click()}>
                      <Upload className="size-4" />{t('changePhoto')}
                    </DropdownMenuItem>
                    <DropdownMenuItem className="min-h-11" variant="destructive" onClick={onRemoveAvatar}>
                      <Trash2 className="size-4" />{t('remove')}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : (
                <button type="button" disabled={saving} aria-label={t('uploadPhoto')} aria-describedby="profile-photo-hint" onClick={() => fileInputRef.current?.click()} className={CAMERA}>
                  <Camera className="size-4" aria-hidden />
                </button>
              )}
              <input
                ref={fileInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp,image/gif"
                className="hidden"
                onChange={onPickFile}
              />
            </>
          }
          meta={<p id="profile-photo-hint" className="text-xs">{t('photoHint')}</p>}
          facts={[
            ...(accountRole ? [{ label: t('role'), value: access?.name ?? tRoles(accountRole) }] : []),
            { label: t('joined'), value: joined },
          ]}
        />

        <PresenceRecordingNote />
        <SettingsGroup icon={UserRound} title={t('accountDetails')}>
          <SettingsRow label={t('displayName')} htmlFor="profile-full-name">
            <Input
              id="profile-full-name"
              value={fullName}
              onChange={(e) => setFullName(e.target.value)}
              placeholder={t('fullNamePlaceholder')}
              maxLength={120}
              disabled={saving}
              required
            />
          </SettingsRow>
          <SettingsRow label={t('email')} htmlFor="profile-email">
            <Input
              id="profile-email"
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              disabled={saving}
              required
            />
          </SettingsRow>
          {emailChangePending && (
            <SettingsBlock>
              <p className="flex items-start gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
                <Mail className="mt-0.5 size-3.5 shrink-0" />
                <span>
                  {t('emailPending', { email: pendingEmail })}
                </span>
              </p>
            </SettingsBlock>
          )}
          {emailChanged && (
            <>
              <SettingsRow label={t('currentPassword')} htmlFor="email-current-password">
                <PasswordInput
                  id="email-current-password"
                  autoComplete="current-password"
                  value={currentPassword}
                  onChange={(e) => setCurrentPassword(e.target.value)}
                  disabled={saving}
                  required
                />
              </SettingsRow>
              {mfa?.enabled !== false ? (
                <SettingsRow label={t('twoStepCode')} hint={t('twoStepCodeHint')} htmlFor="email-mfa-code">
                  <Input
                    id="email-mfa-code"
                    autoComplete="one-time-code"
                    value={mfaCode}
                    onChange={(e) => setMfaCode(e.target.value)}
                    disabled={saving}
                  />
                  <EmailCodeButton />
                </SettingsRow>
              ) : null}
            </>
          )}
          <SettingsRow label={t('userId')}>
            <div className="flex min-h-9 items-center text-sm">{user?.id ? <CopyValue value={user.id} label={t('userId')} /> : '—'}</div>
          </SettingsRow>
        </SettingsGroup>

        <CustomerNameGroup />

        <MyChatLinks />

        <SettingsGroup icon={SlidersHorizontal} title={t('preferences')}>
          <SettingsRow label={tProfile('language')} hint={<span id="profile-language-hint">{tProfile('languageHint')}</span>} htmlFor="profile-language">
            <div className="space-y-1.5">
              <Select
                value={language ?? INHERIT}
                disabled={saving}
                onValueChange={(v) => setLanguage((!v || v === INHERIT ? null : v) as AppLocale | null)}
              >
                <SelectTrigger id="profile-language" aria-describedby="profile-language-hint" className="min-h-11 w-full sm:min-h-9">
                  <SelectValue>{(v: string) => (v === INHERIT ? inheritLabel : tLang(v as AppLocale))}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={INHERIT}>{inheritLabel}</SelectItem>
                  {available.map((code) => <SelectItem key={code} value={code}>{tLang(code)}</SelectItem>)}
                </SelectContent>
              </Select>
              {language && DAILY_ONLY_LOCALES.includes(language) && <p className="text-xs text-muted-foreground">{tSettings('languagePartialHint')}</p>}
            </div>
          </SettingsRow>
          {regions.length > 0 && (
            <SettingsRow label={tProfile('regionFormat')} htmlFor="profile-region">
              <div className="space-y-1.5">
                <Select
                  value={region ?? INHERIT}
                  disabled={saving}
                  onValueChange={(v) => setRegion((!v || v === INHERIT ? null : v) as RegionFormat | null)}
                >
                  <SelectTrigger id="profile-region" className="min-h-11 w-full sm:min-h-9">
                    <SelectValue>{(v: string) => (v === INHERIT ? inheritRegionLabel : regionLabel(v as RegionFormat, shownLocale))}</SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={INHERIT}>{inheritRegionLabel}</SelectItem>
                    {regions.map((tag) => <SelectItem key={tag} value={tag}>{regionLabel(tag, shownLocale)}</SelectItem>)}
                  </SelectContent>
                </Select>
                {shownRegion && <p className="text-xs text-muted-foreground">{regionExample(shownRegion)}</p>}
              </div>
            </SettingsRow>
          )}
          {/* Applies at once and is saved to this device; not part of the Unsaved changes bar. */}
          <AccentColorRow />
        </SettingsGroup>

        {!profile && (
          <p className="text-muted-foreground flex items-center gap-2 text-sm">
            <CircleAlert className="size-4" />
            {t('loading')}
          </p>
        )}

        {/* Saving and discarding happen from the page's Unsaved changes bar;
            this hidden button keeps Enter-to-save inside the form. */}
        <button type="submit" className="sr-only" tabIndex={-1} aria-hidden disabled={saving || !dirty || !profile}>
          {t('saveChanges')}
        </button>
      </form>
    </section>
  );
}
