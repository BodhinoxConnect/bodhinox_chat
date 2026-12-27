/**
 * Operator command for AI calling lines: our own (ca1-d) and those of customers (ca3-b). Run on the worker; the steps are in docs/runbooks/voice-line.md:
 *
 *   npx tsx src/lib/voice/line-cli.ts list     --account <id>
 *   npx tsx src/lib/voice/line-cli.ts add      --account <id> --label <text> --number +91... --trunk <LiveKit trunk id>       our own line: a number of our main Plivo account
 *   npx tsx src/lib/voice/line-cli.ts add      --account <id> --request <id> --number +91... --trunk <LiveKit trunk id>       a customer's
 *   npx tsx src/lib/voice/line-cli.ts connect  --account <id> --line <id> --direct-sip-refused-at <time> --call-rang-at <time>
 *   npx tsx src/lib/voice/line-cli.ts activate --account <id> --line <id> --agent <id> --direct-sip-refused-at <time> --call-rang-at <time> [--fallback-heard-at <time>]
 *   npx tsx src/lib/voice/line-cli.ts allow-forward --account <id> --line <id> --number +91... --answered-at <time>
 *   npx tsx src/lib/voice/line-cli.ts stop-forward  --account <id> --line <id>
 *   npx tsx src/lib/voice/line-cli.ts trunk    --account <id> --line <id> --trunk <LiveKit trunk id>
 *   npx tsx src/lib/voice/line-cli.ts trunk-out --account <id> --line <id> --trunk <LiveKit outbound trunk id>      for calls out; calls in do not change
 *   npx tsx src/lib/voice/line-cli.ts pause    --account <id> --line <id>
 *   npx tsx src/lib/voice/line-cli.ts remove   --account <id> --line <id>
 *
 * Times need a zone: 2027-03-20T15:04+05:30 or 2027-03-20T09:34Z. It takes no password and prints no full phone number: at most
 * the last four digits, and of an unexpected error only its name.
 */
import { parseArgs } from 'node:util';
import { config } from 'dotenv';
import { PlanLimitError } from '@/lib/billing/entitlements';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { voiceLinesEnabled } from './flag';
import {
  activateVoiceLine, addRequestedVoiceLine, allowVoiceLineForward, changeVoiceLineTrunk, connectVoiceLine, createVoiceLine, pauseVoiceLine, removeVoiceLine,
  setVoiceLineOutboundTrunk, VoiceLineError, VoiceLineStepError,
} from './lines';

const ACTIONS = {
  list: ['account'],
  add: ['account', 'number', 'trunk'],
  connect: ['account', 'line', 'direct-sip-refused-at', 'call-rang-at'],
  activate: ['account', 'line', 'agent', 'direct-sip-refused-at', 'call-rang-at'],
  'allow-forward': ['account', 'line', 'number', 'answered-at'],
  'stop-forward': ['account', 'line'],
  trunk: ['account', 'line', 'trunk'],
  'trunk-out': ['account', 'line', 'trunk'],
  pause: ['account', 'line'],
  remove: ['account', 'line'],
} as const;
type Action = keyof typeof ACTIONS;
/** Not always there. The step itself says when one is missing. */
const OPTIONAL: Partial<Record<Action, readonly string[]>> = { add: ['label', 'request'], activate: ['fallback-heard-at'] };

const HELP: Record<VoiceLineError['code'] | VoiceLineStepError['code'], string> = {
  invalid_label: 'the label must have 1 to 80 characters',
  invalid_number: 'the number must be + and 8 to 15 digits, country code first',
  invalid_trunk: 'this is not a LiveKit trunk id (ST_ and letters or digits)',
  already_in_use: 'the number or the trunk is already on a live line',
  request_needed: 'this workspace is a customer (it asked for a number, or is linked at Plivo): a line of our own would pay no monthly price and need no calling terms. Add it with --request <id> instead of --label; if the line is there already, remove it first',
  request_not_found: 'this workspace has no such request',
  request_not_approved: 'the request is not approved, is closed, or has a line with another number or trunk: look in the console under Voice health > Lines',
  workspace_closing: 'this workspace is being deleted: no line is added, connected or activated for it. "pause", "stop-forward" and "remove" still work',
  lines_off: 'VOICE_LINES_ENABLED is not "true" where this command runs: run it on the worker, with the worker\'s variables',
  wallet_off: 'this line pays a monthly price, and VOICE_WALLET_ENABLED or VOICE_AGENT_ENABLED is not "true" where this command runs: run it on the worker, with the worker\'s variables',
  provider_not_checked: 'Plivo could not be asked (no credentials here, or no clear answer): nothing was changed, try again later',
  number_not_in_main_account: 'Plivo does not have this number in our main account, so it is not a line of our own: a customer\'s number is added with --request <id>. If the line is there already, remove it first',
  number_not_in_subaccount: 'Plivo does not have this number in the sub-account linked to this workspace: check the number, the sub-account and the link',
  link_changed: 'the link to Plivo was changed in the console at this moment: look at it there, then run the command again',
  kyc_not_accepted: 'the application of this workspace is not accepted at Plivo, or not linked: look in the console under Voice health > Lines',
  not_connected: 'the line is not connected yet: use "connect" first, then call it and listen to the message',
  no_fallback_test: 'no call that heard the message or was forwarded is stored within 10 minutes of --fallback-heard-at, or none since the last change of the trunk: call the paused line, listen, and give the time',
  tests_before_trunk_change: 'a test is older than the last change of the trunk: repeat both outside tests and the call that hears the message',
  forward_number_changed: 'this is not the staff phone the workspace has set now: ask them, and test the right number',
  forward_to_our_line: 'this number is a line of ours: calls would come back to us',
  terms_not_ready: 'no customer\'s line can go live yet: VOICE_TERMS_VERSION is not set (or mistyped) where this command runs, or the text at /calling-terms is not there. Nothing was charged',
  terms_not_accepted: 'the owner of this workspace has not accepted the calling terms in the version that counts now: ask them to do that in Settings > AI phone calls. Nothing was charged',
  sector_not_answered: 'the request for this number does not say that the business is not in a regulated financial sector: ask the customer. If it is not, remove the line, let them ask for a number again, and add this number with the new request. Nothing was charged',
  invalid_test_times: 'every test must be in the past and less than 24 hours old: repeat it',
  line_not_found: 'this workspace has no such line',
  wrong_status: 'only a pending or paused line can be activated, removed or given another trunk, only a pending one connected, and only an active one paused',
  no_trunk: 'the line has no LiveKit trunk',
  voice_off: 'voice is off in this workspace (Settings > AI phone calls)',
  agent_not_ready: 'the agent is not in this workspace, or it or its voice is switched off',
  no_unanswered_record: 'no call record from Plivo in the last 24 hours, or since the last change of the trunk, shows an unanswered call on this line (or, on a paused line, one that heard the message): wait for the record of the outside call, or repeat it',
  answered_elsewhere: 'Plivo has a call of the last 24 hours on this line that was answered, but not by our agent, or is still being checked: check what the number is connected to, or wait 15 minutes',
  calls_running: 'a call on this line is still running: wait until it has ended',
  rent_unpaid: 'the calling balance of this workspace does not cover the monthly price of the number: the customer must add money first',
};

/** What activation says about the month; 'free' is our own line. */
const RENT_SAYS = {
  paid: 'A month was taken from the calling balance.',
  none: 'No month was taken: none is due yet, or no price is set (Console > Voice health > Lines).',
  unpaid: 'No month was taken: the balance is too low. The line works only until its days of grace are over.',
  free: 'This is our own line: it pays no monthly price.',
};
/** What a line does with a call. */
const STATUS_SAYS = {
  pending: 'It is pending: every call is refused until you connect it.',
  paused: 'It is paused: the agent answers when you activate it.',
  active: 'It is active and takes calls.',
};

class UsageError extends Error {}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** LiveKit names a SIP trunk ST_ and letters or digits. */
const LIVEKIT_TRUNK = /^ST_[A-Za-z0-9]{1,125}$/;
const ZONED_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;

/** The action and exactly its own options, all but the optional ones. An option of another action is refused, not ignored. */
function parse(argv: string[]): { action: Action; has: (name: string) => boolean; get: (name: string) => string; id: (name: string) => string; time: (name: string) => Date } {
  const action = argv[0] as Action;
  if (!Object.hasOwn(ACTIONS, action ?? '')) throw new UsageError(`the first word must be one of: ${Object.keys(ACTIONS).join(', ')}`);
  const needed: readonly string[] = ACTIONS[action], names = [...needed, ...(OPTIONAL[action] ?? [])];
  let values: Record<string, unknown>;
  try {
    ({ values } = parseArgs({ args: argv.slice(1), strict: true, options: Object.fromEntries(names.map((name) => [name, { type: 'string' as const }])) }));
  } catch {
    throw new UsageError(`${action} takes only ${names.map((name) => `--${name}`).join(', ')}`);
  }
  const get = (name: string): string => {
    const value = values[name];
    if (typeof value !== 'string' || !value.trim()) throw new UsageError(`--${name} is missing`);
    return value.trim();
  };
  const has = (name: string) => values[name] !== undefined;
  names.filter((name) => needed.includes(name) || has(name)).forEach(get);
  return {
    action, has, get,
    id: (name) => { if (!UUID.test(get(name))) throw new UsageError(`--${name} must be an id`); return get(name); },
    time: (name) => {
      const at = new Date(ZONED_TIME.test(get(name)) ? get(name) : NaN);
      if (Number.isNaN(at.getTime())) throw new UsageError(`--${name} must be a time with its zone, such as 2027-03-20T15:04+05:30`);
      return at;
    },
  };
}

interface ListedLine { id: string; label: string; status: string; last_four: string }

async function run(argv: string[], write: (line: string) => void): Promise<void> {
  const { action, has, get, id, time } = parse(argv);
  const accountId = id('account');
  // The + makes the operator type the country code; ten bare digits would be stored as another country's number.
  const digits = (number: string) => { if (!number.startsWith('+')) throw new VoiceLineError('invalid_number'); return number.slice(1); };
  // The app takes any short text as a trunk id. A mistyped one would pass activation and then refuse every call.
  const trunk = () => { if (!LIVEKIT_TRUNK.test(get('trunk'))) throw new VoiceLineError('invalid_trunk'); return get('trunk'); };
  // After a step that is done, so a name that cannot be read is no failure. Quoted: it is the customer's own text.
  const print = async (text: string) => {
    const name = await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<{ name: string }[]>`SELECT name FROM accounts WHERE id=${accountId}::uuid`, getWorkerPrisma())
      .then(([row]) => row?.name, () => undefined);
    write(`Workspace ${name === undefined ? accountId : JSON.stringify(name)}: ${text}`);
  };
  switch (action) {
    case 'list': {
      const lines = await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<ListedLine[]>`
        SELECT id::text AS id, label, status, right(phone_number, 4) AS last_four FROM voice_lines
        WHERE account_id=${accountId}::uuid AND deleted_at IS NULL ORDER BY created_at, id`, getWorkerPrisma());
      for (const line of lines) write(`${line.id}  ${line.status}  ...${line.last_four}  ${line.label}`);
      if (!lines.length) write('No lines.');
      return;
    }
    case 'add': {
      if (has('label') === has('request')) throw new UsageError('add takes either --request (a customer\'s line) or --label (our own)');
      const requestId = has('request') ? id('request') : null, phoneNumber = digits(get('number')), sipTrunkId = trunk();
      if (requestId) {
        const line = await addRequestedVoiceLine({ accountId }, { requestId, phoneNumber, sipTrunkId });
        await print(`This request has the line ${line.id}. ${STATUS_SAYS[line.status]}`);
        return;
      }
      const line = await createVoiceLine({ accountId }, { label: get('label'), phoneNumber, sipTrunkId });
      await print(`Added ${line.id}. It is pending: every call is refused until you activate it.${voiceLinesEnabled() ? '' : ' NOTE: VOICE_LINES_ENABLED is off here, so Plivo was not asked whose number this is.'}`);
      return;
    }
    case 'connect':
      await connectVoiceLine({ accountId }, { lineId: id('line'), directSipRefusedAt: time('direct-sip-refused-at'), callRangAt: time('call-rang-at') });
      await print('Connected and paused. Call the number now: you must hear the message. About 10 minutes later, when Plivo has its record, activate the line with the time of that call.');
      return;
    case 'activate': {
      const { rent, releaseRequested } = await activateVoiceLine({ accountId }, {
        lineId: id('line'), agentId: id('agent'), directSipRefusedAt: time('direct-sip-refused-at'), callRangAt: time('call-rang-at'),
        ...(has('fallback-heard-at') && { fallbackHeardAt: time('fallback-heard-at') }),
      });
      await print(`Active. The line takes calls now. ${RENT_SAYS[rent ?? 'free']}${releaseRequested ? ' NOTE: the owner has asked to give this number back. Ask them whether they still want that.' : ''}`);
      return;
    }
    case 'allow-forward':
      await allowVoiceLineForward({ accountId }, id('line'), { number: digits(get('number')), answeredAt: time('answered-at') });
      await print('Allowed. Calls the agent cannot take may ring this staff phone while the workspace has chosen that. If a test call through the line does not reach it, use "stop-forward".');
      return;
    case 'stop-forward':
      await allowVoiceLineForward({ accountId }, id('line'), null);
      await print('Stopped. No call is forwarded to the staff phone.');
      return;
    case 'trunk':
      await changeVoiceLineTrunk({ accountId }, id('line'), trunk());
      await print('The line has this trunk. If that is a change, it is pending again and refuses every call: repeat both outside tests, then connect and activate it.');
      return;
    case 'trunk-out':
      await setVoiceLineOutboundTrunk({ accountId }, id('line'), trunk());
      await print('Calls out from this line use this trunk. It switches nothing on, and calls in go on as before.');
      return;
    case 'pause':
      await pauseVoiceLine({ accountId }, id('line'));
      await print(voiceLinesEnabled() ? 'Paused. The agent takes no new calls: callers hear the message, or the tested staff phone rings. When an admin has suspended the workspace, or it is being deleted, they hear nothing: the call is not answered. Running calls go on.'
        : 'Paused. New calls are refused; running calls go on.');
      return;
    case 'remove':
      await removeVoiceLine({ accountId }, id('line'));
      await print('Removed. The number and the trunk can be added again. Nothing was given back: the number is still rented at Plivo until you give it back there.');
  }
}

/** Runs one action. Returns the exit code: 0 done, 1 refused or failed, 2 wrong use. */
export async function lineCli(argv: string[], print: (line: string) => void = console.log, warn: (line: string) => void = console.error): Promise<number> {
  try {
    await run(argv, print);
    return 0;
  } catch (error) {
    if (error instanceof UsageError) { warn(`Wrong use: ${error.message}.`); return 2; }
    if (error instanceof VoiceLineError || error instanceof VoiceLineStepError) {
      const open = error instanceof VoiceLineError && error.openRequest;
      warn(`Refused (${error.code}): ${HELP[error.code]}.${open ? ` Its open request is ${open}.` : ''}`);
    }
    else if (error instanceof PlanLimitError) warn(`Refused (${error.code}): ${error.message}`);
    // A database error can quote the values it was given, the number among them.
    else warn(`Failed (${error instanceof Error ? error.name : 'unknown'}). Run "list" to see how the line stands.`);
    return 1;
  }
}

if (/line-cli(\.ts)?$/.test(process.argv[1] ?? '')) {
  config({ path: process.env.DATABASE_ENV_FILE || '.env.local', quiet: true });
  void lineCli(process.argv.slice(2)).then(async (code) => {
    process.exitCode = code;
    await disconnectDatabases();
  });
}
