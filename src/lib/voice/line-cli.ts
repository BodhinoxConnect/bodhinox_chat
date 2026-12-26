/**
 * Operator command for our own AI calling line (ca1-d). Run on the worker; the steps are in docs/runbooks/voice-line.md:
 *
 *   npx tsx src/lib/voice/line-cli.ts list     --account <id>
 *   npx tsx src/lib/voice/line-cli.ts add      --account <id> --label <text> --number +91... --trunk <LiveKit trunk id>
 *   npx tsx src/lib/voice/line-cli.ts activate --account <id> --line <id> --agent <id> --direct-sip-refused-at <time> --call-rang-at <time>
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
import { activateVoiceLine, createVoiceLine, pauseVoiceLine, removeVoiceLine, VoiceLineError, VoiceLineStepError } from './lines';

const ACTIONS = {
  list: ['account'],
  add: ['account', 'label', 'number', 'trunk'],
  activate: ['account', 'line', 'agent', 'direct-sip-refused-at', 'call-rang-at'],
  pause: ['account', 'line'],
  remove: ['account', 'line'],
} as const;
type Action = keyof typeof ACTIONS;

const HELP: Record<VoiceLineError['code'] | VoiceLineStepError['code'], string> = {
  invalid_label: 'the label must have 1 to 80 characters',
  invalid_number: 'the number must be + and 8 to 15 digits, country code first',
  invalid_trunk: 'this is not a LiveKit trunk id (ST_ and letters or digits)',
  already_in_use: 'the number or the trunk is already on a live line',
  invalid_test_times: 'both outside tests must be in the past and less than 24 hours old: repeat them',
  line_not_found: 'this workspace has no such line',
  wrong_status: 'only a pending or paused line can be activated or removed, and only an active one paused',
  no_trunk: 'the line has no LiveKit trunk',
  voice_off: 'voice is off in this workspace (Settings > AI phone calls)',
  agent_not_ready: 'the agent is not in this workspace, or it or its voice is switched off',
  no_unanswered_record: 'no call record from Plivo in the last 24 hours shows an unanswered call on this line: wait for the record of the outside call, or repeat it',
  answered_elsewhere: 'Plivo has a call of the last 24 hours on this line that was answered, but not by our agent, or is still being checked: check what the number is connected to, or wait 15 minutes',
  calls_running: 'a call on this line is still running: wait until it has ended',
  rent_unpaid: 'the calling balance of this workspace does not cover the monthly price of the number: the customer must add money first',
};

class UsageError extends Error {}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** LiveKit names a SIP trunk ST_ and letters or digits. */
const LIVEKIT_TRUNK = /^ST_[A-Za-z0-9]{1,125}$/;
const ZONED_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;

/** The action and exactly its own options, all of them. An option of another action is refused, not ignored. */
function parse(argv: string[]): { action: Action; get: (name: string) => string; id: (name: string) => string; time: (name: string) => Date } {
  const action = argv[0] as Action;
  if (!Object.hasOwn(ACTIONS, action ?? '')) throw new UsageError(`the first word must be one of: ${Object.keys(ACTIONS).join(', ')}`);
  const names: readonly string[] = ACTIONS[action];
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
  names.forEach(get);
  return {
    action, get,
    id: (name) => { if (!UUID.test(get(name))) throw new UsageError(`--${name} must be an id`); return get(name); },
    time: (name) => {
      const at = new Date(ZONED_TIME.test(get(name)) ? get(name) : NaN);
      if (Number.isNaN(at.getTime())) throw new UsageError(`--${name} must be a time with its zone, such as 2027-03-20T15:04+05:30`);
      return at;
    },
  };
}

interface ListedLine { id: string; label: string; status: string; last_four: string }

async function run(argv: string[], print: (line: string) => void): Promise<void> {
  const { action, get, id, time } = parse(argv);
  const accountId = id('account');
  switch (action) {
    case 'list': {
      const lines = await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<ListedLine[]>`
        SELECT id::text AS id, label, status, right(phone_number, 4) AS last_four FROM voice_lines
        WHERE account_id=${accountId}::uuid AND deleted_at IS NULL ORDER BY created_at, id`, getWorkerPrisma());
      for (const line of lines) print(`${line.id}  ${line.status}  ...${line.last_four}  ${line.label}`);
      if (!lines.length) print('No lines.');
      return;
    }
    case 'add': {
      // The + makes the operator type the country code; ten bare digits would be stored as another country's number.
      const number = get('number');
      if (!number.startsWith('+')) throw new VoiceLineError('invalid_number');
      // The app takes any short text as a trunk id. A mistyped one would pass activation and then refuse every call.
      if (!LIVEKIT_TRUNK.test(get('trunk'))) throw new VoiceLineError('invalid_trunk');
      const line = await createVoiceLine({ accountId }, { label: get('label'), phoneNumber: number.slice(1), sipTrunkId: get('trunk') });
      print(`Added ${line.id}. It is pending: every call is refused until you activate it.`);
      return;
    }
    case 'activate':
      await activateVoiceLine({ accountId }, {
        lineId: id('line'), agentId: id('agent'), directSipRefusedAt: time('direct-sip-refused-at'), callRangAt: time('call-rang-at'),
      });
      print('Active. The line takes calls now.');
      return;
    case 'pause':
      await pauseVoiceLine({ accountId }, id('line'));
      print('Paused. New calls are refused; running calls go on.');
      return;
    case 'remove':
      await removeVoiceLine({ accountId }, id('line'));
      print('Removed. The number and the trunk can be added again.');
  }
}

/** Runs one action. Returns the exit code: 0 done, 1 refused or failed, 2 wrong use. */
export async function lineCli(argv: string[], print: (line: string) => void = console.log, warn: (line: string) => void = console.error): Promise<number> {
  try {
    await run(argv, print);
    return 0;
  } catch (error) {
    if (error instanceof UsageError) { warn(`Wrong use: ${error.message}.`); return 2; }
    if (error instanceof VoiceLineError || error instanceof VoiceLineStepError) warn(`Refused (${error.code}): ${HELP[error.code]}.`);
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
