'use client';

/**
 * Settings > Messenger: the Pages the person shared in the Facebook login, shown once after the login came back.
 * Tick up to ten and connect them. The server connects them one after another, so it can take minutes: everything is
 * locked meanwhile. A Page that failed stays ticked with its reason; the login stays valid for 10 minutes until every
 * chosen Page is connected. No token ever reaches the browser.
 */
import { useEffect, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { instagramCall, jsonInit } from '@/components/instagram/comment-rules-editor';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { PageLoading } from '@/components/ui/page-loading';
import type { PageChoice } from '@/lib/messenger/connection';
import { cn } from '@/lib/utils';
import { SETTINGS_ROW_HAIRLINE, SettingsBlock, SettingsGroup } from '../settings-row';
import { answerErrorKey, pageErrorKey, type MessengerErrorKey } from './messenger-errors';

/** The route's limit for one request (MAX_PAGES_PER_CONNECT). */
export const PICK_MAX = 10;

type Failed = Record<string, MessengerErrorKey>;

/** Why a Page has no tick box, or null when it can be connected. */
export function blockedReason(page: PageChoice): 'missingTasks' | 'noAccess' | null {
  if (page.connectable) return null;
  return page.missingTasks.length ? 'missingTasks' : 'noAccess';
}

interface ConnectAnswer { connected: string[]; failed: Failed; error: MessengerErrorKey | 'noAnswer' | null }

/** What a connect answer says: who is connected, each Page's reason, and one sentence when there is no reason per Page. */
export function readConnectAnswer(ok: boolean, json: Record<string, unknown>): ConnectAnswer {
  const list = (value: unknown) => (Array.isArray(value) ? (value as { pageId: string; code?: string }[]) : []);
  const connected = ok ? list(json.connected).map((page) => page.pageId) : [];
  const failed: Failed = Object.fromEntries(list(json.failed).map((page) => [page.pageId, pageErrorKey(page.code)]));
  const explained = ok || Object.keys(failed).length > 0;
  // No JSON of ours (a proxy gave up waiting): the server may still have connected some Pages.
  return { connected, failed, error: explained ? null : json.error === undefined ? 'noAnswer' : answerErrorKey(json) };
}

export function MessengerPicker({ connectedIds, onConnected, onLogin, busy, setBusy }: {
  /** Facebook ids of the Pages that work already: ticking one repairs its connection. */
  connectedIds: ReadonlySet<string>;
  /** Some Pages were connected (`count` 0: perhaps, the answer was lost): load the list again. `done`: every chosen one, which ends the login. */
  onConnected: (count: number, done: boolean) => void;
  /** Starts the Facebook login again. */
  onLogin: () => void;
  /** What the settings page is doing; 'pick' while this connects, so nothing else can be started. */
  busy: string | null;
  setBusy: (busy: string | null) => void;
}) {
  const [choices, setChoices] = useState<PageChoice[] | null>(null);
  const [ticked, setTicked] = useState<string[]>([]);
  const [failed, setFailed] = useState<Failed>({});
  const [error, setError] = useState<MessengerErrorKey | 'noAnswer' | null>(null);
  const [connecting, setConnecting] = useState(0);
  const running = useRef(false);

  useEffect(() => {
    let live = true;
    void instagramCall('/api/messenger/choices', jsonInit('POST', {})).then(({ ok, json }) => {
      if (!live) return;
      if (!ok) { setError(answerErrorKey(json)); return; }
      const pages = Array.isArray(json.pages) ? (json.pages as PageChoice[]) : [];
      setChoices(pages);
      const open = pages.filter((page) => page.connectable);
      if (open.length === 1) setTicked([open[0].pageId]);
    }).catch(() => { if (live) setError('errors.generic'); });
    return () => { live = false; };
  }, []);

  const connect = async () => {
    // A ref, not the state: a second click before the next render must not start a second connect.
    if (running.current || !ticked.length) return;
    running.current = true;
    setConnecting(ticked.length);
    setBusy('pick');
    setFailed({});
    setError(null);
    const answer: ConnectAnswer = await instagramCall('/api/messenger/connect', jsonInit('POST', { pageIds: ticked }))
      .then(({ ok, json }) => readConnectAnswer(ok, json))
      .catch((): ConnectAnswer => ({ connected: [], failed: {}, error: 'noAnswer' }));
    running.current = false;
    setConnecting(0);
    setBusy(null);
    setFailed(answer.failed);
    setError(answer.error);
    setTicked((current) => current.filter((id) => !answer.connected.includes(id)));
    setChoices((current) => current?.filter((page) => !answer.connected.includes(page.pageId)) ?? null);
    if (answer.connected.length || answer.error === 'noAnswer') onConnected(answer.connected.length, !answer.error && !Object.keys(answer.failed).length);
  };

  return (
    <PickerView choices={choices} ticked={ticked} failed={failed} error={error} connecting={connecting} connectedIds={connectedIds}
      locked={!!busy} loginBusy={busy === 'login'} onLogin={onLogin} onConnect={() => void connect()}
      onTick={(pageId, on) => setTicked((current) => (on ? [...current.filter((id) => id !== pageId), pageId].slice(0, PICK_MAX) : current.filter((id) => id !== pageId)))} />
  );
}

export function PickerView({ choices, ticked, failed, error, connecting, connectedIds, locked, loginBusy, onTick, onConnect, onLogin }: {
  choices: PageChoice[] | null;
  ticked: readonly string[];
  failed: Failed;
  error: MessengerErrorKey | 'noAnswer' | null;
  /** How many Pages are being connected; 0 = none. */
  connecting: number;
  connectedIds: ReadonlySet<string>;
  /** Something on the page is running: no button works. */
  locked: boolean;
  loginBusy: boolean;
  onTick: (pageId: string, on: boolean) => void;
  onConnect: () => void;
  onLogin: () => void;
}) {
  const t = useTranslations('Settings.messenger');
  const full = ticked.length >= PICK_MAX;
  const empty = choices?.length === 0;
  return (
    <SettingsGroup
      testId="messenger-picker"
      title={t('pickTitle')}
      action={choices && !empty ? (
        <Button type="button" size="sm" className="min-h-11 sm:min-h-8" onClick={onConnect} disabled={locked || !ticked.length}>
          {connecting > 0 && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
          {connecting > 0 ? t('connecting') : t('connectPages', { count: ticked.length })}
        </Button>
      ) : undefined}
    >
      {error && (
        <SettingsBlock className="flex flex-wrap items-center gap-3">
          <p role="alert" className="text-destructive min-w-0 flex-[1_1_14rem] text-sm">{t(error)}</p>
          {(!choices || error === 'errors.state_mismatch') && <LoginAgain busy={loginBusy} locked={locked} onClick={onLogin} />}
        </SettingsBlock>
      )}
      {!choices && !error && <SettingsBlock><PageLoading rows={2} /></SettingsBlock>}
      {empty && (
        <SettingsBlock className="flex flex-wrap items-center gap-3">
          <p className="text-muted-foreground min-w-0 flex-[1_1_14rem] text-sm">{t('noPagesShared')}</p>
          <LoginAgain busy={loginBusy} locked={locked} onClick={onLogin} />
        </SettingsBlock>
      )}
      {choices && !empty && (
        <SettingsBlock>
          {/* One live region: it changes from the help to the progress, so a screen reader hears both. */}
          <p role="status" className="text-muted-foreground text-sm">
            {connecting > 0 ? t('connectingHelp', { count: connecting }) : full ? t('pickLimit', { max: PICK_MAX }) : t('pickHelp', { max: PICK_MAX })}
          </p>
        </SettingsBlock>
      )}
      {choices?.map((page) => {
        const blocked = blockedReason(page);
        const checked = ticked.includes(page.pageId);
        const reason = failed[page.pageId];
        const disabled = !!blocked || locked || (full && !checked);
        const noteId = `messenger-pick-${page.pageId}`;
        const note = blocked ? t(blocked) : reason ? t(reason) : connectedIds.has(page.pageId) ? t('pickConnected') : null;
        return (
          <label key={page.pageId} data-testid="messenger-choice"
            className={cn(SETTINGS_ROW_HAIRLINE, 'flex min-h-11 items-center gap-3 px-4 py-2.5', disabled ? 'cursor-not-allowed' : 'cursor-pointer')}>
            <Checkbox checked={checked} disabled={disabled} aria-describedby={note ? noteId : undefined}
              onCheckedChange={(on) => onTick(page.pageId, on === true)} />
            <span className="min-w-0 flex-1">
              <span className={cn('block text-sm font-medium break-words', blocked ? 'text-muted-foreground' : 'text-foreground')}>{page.name || page.pageId}</span>
              {note && <span id={noteId} className={cn('block text-xs', reason ? 'text-destructive' : 'text-muted-foreground')}>{note}</span>}
            </span>
          </label>
        );
      })}
    </SettingsGroup>
  );
}

function LoginAgain({ busy, locked, onClick }: { busy: boolean; locked: boolean; onClick: () => void }) {
  const t = useTranslations('Settings.messenger');
  return (
    <Button type="button" size="sm" variant="outline" className="min-h-11 sm:min-h-8" onClick={onClick} disabled={locked}>
      {busy && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
      {t('loginAgain')}
    </Button>
  );
}
