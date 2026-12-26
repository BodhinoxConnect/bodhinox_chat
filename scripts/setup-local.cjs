// Local practice setup, the same on every computer (docs/team-workflow.md, section 3).
// Starts a Docker database and a Docker mailbox, applies every migration, and writes
// .env.local (app, worker) and .env.test (tests, demo data) with local values only.
//
//   npm run setup:local                 first time, and again after pulling new migrations
//   npm run setup:local -- --replace    the env files here are not from this script: move them to a
//                                       folder outside the project, then write local ones
//   npm run setup:local -- --port 3001  app address for a second copy running at the same time
//
// In a worktree it takes the database login and keys from the main folder, so both share one database.
const { execFileSync, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MARK = '# Local practice values only. Made by';
const DB_FILE = '.env.test.docker';
const FILES = ['.env.local', '.env.test'];
const args = process.argv.slice(2);
const portAt = args.indexOf('--port');
const port = portAt < 0 ? null : args[portAt + 1];

const stop = (message) => { console.error(`STOPPED: ${message}`); process.exit(1); };
const read = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null);
const own = (file) => /^# (Local practice values only\. Made by|Made by make-local-env\.cjs)/.test(read(file) ?? '');
const values = (file) => require('dotenv').parse(fs.readFileSync(file));

if (port !== null && !/^\d{4,5}$/.test(port ?? '')) stop('--port needs a number, for example --port 3001.');

// Checked before anything starts: a file from somewhere else may hold live values.
const foreign = FILES.filter((file) => fs.existsSync(file) && !own(file));
if (foreign.length && !args.includes('--replace')) {
  stop(`${foreign.join(' and ')} was not made by this script and may hold live values. Nothing was changed.\n`
    + 'To keep a copy outside the project and write local ones: npm run setup:local -- --replace');
}

if (spawnSync('docker', ['info'], { stdio: 'ignore' }).status !== 0) stop('start Docker Desktop first.');

const git = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' });
const main = git.status === 0 ? path.dirname(git.stdout.trim()) : process.cwd();
// A worktree with its own TEST_DB_CONTAINER gets its own login; otherwise the main folder's is shared.
if (!process.env.TEST_DB_CONTAINER && !fs.existsSync(DB_FILE) && fs.existsSync(path.join(main, DB_FILE))) {
  fs.copyFileSync(path.join(main, DB_FILE), DB_FILE);
}

if (spawnSync(process.execPath, ['scripts/test-db-local.cjs', 'setup'], { stdio: 'inherit' }).status !== 0) {
  stop('the local database did not start. "Authentication failed" means it was made from another folder: see docs/team-workflow.md, section 3.');
}

// Mail from the local app lands here (http://localhost:8025) and never reaches a real person.
const mail = spawnSync('docker', ['inspect', '-f', '{{.State.Running}}', 'mailpit'], { encoding: 'utf8' });
if (mail.status !== 0) {
  execFileSync('docker', ['run', '-d', '--name', 'mailpit', '--restart', 'unless-stopped',
    '-p', '127.0.0.1:1025:1025', '-p', '127.0.0.1:8025:8025', 'axllent/mailpit'], { stdio: ['ignore', 'ignore', 'inherit'] });
} else if (mail.stdout.trim() !== 'true') {
  execFileSync('docker', ['start', 'mailpit'], { stdio: 'ignore' });
}

const db = values(DB_FILE);
for (const [key, value] of Object.entries(db)) {
  if (new URL(value).hostname !== '127.0.0.1') stop(`${key} in ${DB_FILE} is not a local database.`);
}

if (foreign.length) {
  const folder = path.join(os.homedir(), 'bodhinox-local-backups', new Date().toISOString().replace(/[:.]/g, '-'));
  fs.mkdirSync(folder, { recursive: true });
  for (const file of foreign) {
    fs.copyFileSync(file, path.join(folder, file));
    fs.rmSync(file);
  }
  console.log(`Moved ${foreign.join(' and ')} to ${folder}. Keep that folder private.`);
}

// Earlier local keys stay, so saved practice data and sign-ins keep working.
const earlier = ['.env.local', path.join(main, '.env.local')].find(own);
const secret = () => crypto.randomBytes(32).toString('hex');
let base = earlier && values(earlier);
if (!base) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  base = { AUTH_JWT_PRIVATE_KEY: privateKey, AUTH_JWT_PUBLIC_KEY: publicKey, AUTH_JWT_KID: 'local', AUTH_JWT_AUDIENCE: 'bodhinox-chat-api',
    AUTH_MFA_ENCRYPTION_KEY: secret(), ENCRYPTION_KEY: secret(), AUTOMATION_CRON_SECRET: secret(), META_APP_SECRET: secret(),
    AUTOMATION_TIMEZONE: 'Asia/Kolkata' };
}
const app = port ? `http://localhost:${port}` : (base.APP_URL ?? 'http://localhost:3000');
base = { ...base, APP_URL: app, NEXT_PUBLIC_SITE_URL: app, AUTH_JWT_ISSUER: app };

const appDb = Object.fromEntries(Object.entries(db).filter(([key]) => !key.startsWith('TEST_')));
const testKeys = ['APP_URL', 'NEXT_PUBLIC_SITE_URL', 'AUTH_JWT_PRIVATE_KEY', 'AUTH_JWT_PUBLIC_KEY', 'AUTH_JWT_KID', 'AUTH_JWT_ISSUER',
  'AUTH_JWT_AUDIENCE', 'AUTH_MFA_ENCRYPTION_KEY', 'ENCRYPTION_KEY', 'AUTOMATION_CRON_SECRET', 'META_APP_SECRET'];
const save = (file, content) => fs.writeFileSync(file,
  `${MARK} scripts/setup-local.cjs.\n${Object.entries(content).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join('\n')}\n`);
save('.env.local', { ...base, ...appDb, SMTP_URL: 'smtp://127.0.0.1:1025', AUTH_EMAIL_FROM: 'local@example.invalid' });
save('.env.test', { ...Object.fromEntries(testKeys.map((key) => [key, base[key]])), ...db });
console.log(`Ready. App: ${app} after "npm run dev". Mailbox: http://localhost:8025`);
