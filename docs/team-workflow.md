# Team workflow

The one guide for every computer (System A, B, C, D and any added later) and every developer.
It lives in `main`. If another copy differs, this one wins. The working rules and one page per
system are in [systems/](systems/RULES.md). Plans and status are in `BodhinoxConnect/bodhinox-docs`.

1. [How it works](#1-how-it-works)
2. [Set up a new computer](#2-set-up-a-new-computer)
3. [The local database](#3-the-local-database)
4. [Build a feature, start to finish](#4-build-a-feature-start-to-finish)
5. [Several systems at the same time](#5-several-systems-at-the-same-time)
6. [Conflicts](#6-conflicts)
7. [Database changes](#7-database-changes)
8. [Going live, backups and versions](#8-going-live-backups-and-versions)
9. [Never do this](#9-never-do-this)
10. [Rules for Claude](#10-rules-for-claude)

---

## 1. How it works

GitHub `main` is the only shared copy of the code. A system never copies code from another
system. Each one sends finished work to `main` and takes everyone's work from `main`.

```
new branch from main -> build -> test locally -> push -> pull request -> green checks
   -> take the latest main again -> merge into main -> live -> every system pulls main
```

**Merging into `main` puts the code live.** The checks run, the database changes are applied to
the live database, then Railway deploys web and worker. GitHub refuses direct pushes to `main`,
force-pushes and deleting it.

| System | Work |
|---|---|
| A, Alpha | All waves except the calling agent and the phone apps |
| B, Bravo | The task the owner names |
| C, Charlie | Android and iPhone apps |
| D, Delta | AI Calling Agent, Book_App and other work the owner names |
| E, F, ... | The owner adds a row here before work starts |

| Folder on every computer | Used for |
|---|---|
| `bodhinox_chat` (the main folder) | A clean copy of `main`. Pull here; do not build here. |
| `bodhinox_chat_worktrees\<task>` | One task on its own branch. Deleted after the merge. |

A folder can hold only one branch at a time. A worktree is a second folder of the same project,
so a task never disturbs the clean copy. Keep at most three per computer.

**The worktrees folder is empty when nothing is being built.** Each worktree has one life: create,
build, test, merge, delete, on the same day as the merge. Put nothing else there: no logs, notes,
backups or other projects.

---

## 2. Set up a new computer

Do this once. The computer needs about 15 GB of free disk space.

1. Install Git, Node.js 24, GitHub CLI and Docker Desktop. Start Docker Desktop.
   ```powershell
   winget install --id Git.Git -e
   winget install --id OpenJS.NodeJS.24 -e
   winget install --id GitHub.cli -e
   winget install --id Docker.DockerDesktop -e
   ```
   Open a new PowerShell window. `node -v` must show v24. If Docker asks for WSL, run
   `wsl --install` as administrator and restart.
2. Sign in to GitHub and set the name on commits. The owner's computers use `bodhinoxtech`. Every
   other developer uses their own GitHub account and its own `noreply` email address.
   ```powershell
   gh auth login
   gh auth setup-git
   git config --global user.name "Bodhinox"
   git config --global user.email "363076642+bodhinoxtech@users.noreply.github.com"
   git config --global core.longpaths true
   ```
3. Download the code. Use a normal folder, not OneDrive.
   ```powershell
   git clone https://github.com/BodhinoxConnect/bodhinox_chat.git
   cd bodhinox_chat
   npm ci
   mkdir ..\bodhinox_chat_worktrees
   ```
4. Set up the local database (section 3).
5. For Claude Code, install the plugin that brings the shared rules, then type `/system b` (your
   letter) in a session in this folder.
   ```powershell
   claude plugin install bodhinox-usage --marketplace BodhinoxConnect/bodhinox-usage
   ```

A new system also needs its row in section 1, a page in `docs/systems/` and a page
`state/system-<letter>.md` in `bodhinox-docs`. A new developer gets **Write** access to this repo, never the owner's password,
and no Railway, Meta or Razorpay access.

---

## 3. The local database

Every system builds and tests against its own database in Docker. It has the same tables as the
live one and only practice data. Nothing done there can reach a customer.

**Set it up** (Docker Desktop must be running):

```powershell
npm run setup:local
```

It starts the database, applies all database changes, starts a local mailbox, and writes
`.env.local` and `.env.test` with local values.

If it says a file "was not made by this script", that file is older and may hold live values.
This moves it to `bodhinox-local-backups` in your user folder and writes local ones. Keep that
folder private.

```powershell
npm run setup:local -- --replace
```

**Use the app:**

1. `npm run dev`, then open http://localhost:3000. For background jobs, also run `npm run worker`
   in a second window.
2. Sign up with a made-up address such as `owner@example.invalid`. The confirmation email is at
   http://localhost:8025. No email leaves the computer.
3. Fill the screens with sample data: `npm run seed:demo -- owner@example.invalid`

WhatsApp, Instagram, AI and payments do not work locally, because the live keys are left out on
purpose.

| Moment | What to do |
|---|---|
| You pulled new code with database changes | `npm run setup:local` again |
| New worktree | `npm run setup:local` there; it shares the main folder's database |
| Two copies of the app at once | `npm run setup:local -- --port 3001`, then `npm run dev -- -p 3001` in the second one |
| Your branch adds database changes | Give the worktree its own database (below) |
| Start again with an empty database | `node scripts/test-db-local.cjs stop`, then `npm run setup:local`. This erases the practice data. |
| "Authentication failed" | The database was made from another folder. If nobody needs its practice data: `docker rm -f -v bodhinox-test-db`, delete `.env.test.docker`, then `npm run setup:local` |

A branch with new database changes must not alter the database your other tasks share. In its
worktree, before the first `npm run setup:local`, and in every new window there:

```powershell
$env:TEST_DB_CONTAINER = "bodhinox-db-shop-filter"
$env:TEST_DB_PORT = "55433"
```

Remove that database when the task is merged: `docker rm -f -v bodhinox-db-shop-filter`.
Sample data (`seed:demo`) works only in the shared database.

**Never** put a live database address or live keys in a local file.

---

## 4. Build a feature, start to finish

Example: System B builds a shop filter. Every system does the same with its own letter.

**Step 1. Take the latest code.** In the main folder:

```powershell
git switch main
git pull --ff-only
npm ci
```

`npm ci` is needed only when `package-lock.json` changed.

**Step 2. Check that nobody is changing the same files.**

```powershell
gh pr list
gh pr diff 123 --name-only
```

If an open pull request changes the same files, agree with the owner who goes first.

**Step 3. Start a branch in its own folder.** The name is `<system>/<type>/<task>`. Types: `feat`,
`fix`, `chore`, `docs`.

```powershell
git worktree add ..\bodhinox_chat_worktrees\shop-filter -b b/feat/shop-filter origin/main
cd ..\bodhinox_chat_worktrees\shop-filter
npm ci
npm run setup:local
```

**Step 4. Build in small steps, and push at least once a day.** Unpushed work is lost if the
laptop breaks.

```powershell
git status
git add -A
git commit -m "feat(shop): add filter"
git push -u origin HEAD
```

`git status` must not list a `.env` file. After the first push, open a draft pull request so other
systems can see the work:

```powershell
gh pr create --draft --fill
```

**Step 5. Take the latest `main` into the branch every day.** This is how System B gets the work
of A, C and D while still building.

```powershell
git fetch origin
git merge origin/main
npm ci
npm run setup:local
```

The last two are needed only when packages or database changes came in.

**Step 6. Check it on the computer.**

```powershell
npm run typecheck
npm run lint
npm run test:all:local
```

Also open the changed screens with `npm run dev`.

**Step 7. Ask for the merge.** Repeat step 5, push, then:

```powershell
gh pr ready
gh pr checks --watch
```

If a check fails, fix it on the same branch and push again.

**Step 8. Merge into `main`.** Only when all of these are true:

- all checks are green, and the branch contains the latest `main`;
- another worker or person has reviewed it;
- the new feature is behind a switch that is off;
- the owner approved it, or gave standing permission for this work;
- the database backup and tag of section 8 exist.

```powershell
gh pr merge --merge
```

Only one pull request is merged at a time. Wait until it is live before the next one.

**Step 9. Confirm it is live.** In Railway, web and worker must both show **Success** for this
commit. A green mark on GitHub is not proof.

**Step 10. Clean up.** In the main folder:

```powershell
git switch main
git pull --ff-only
git worktree remove ..\bodhinox_chat_worktrees\shop-filter
git branch -d b/feat/shop-filter
git fetch --prune
```

GitHub deletes its copy of the branch by itself. If git refuses to remove a worktree or a branch,
it holds work that is not saved or not merged: look at it first, do not force it. If a task is
dropped, push its branch, then remove the worktree the same way.

**Step 11. The other systems.** Each one does step 1 at its next start, and step 5 on every branch
it still has open. Then all systems have the same code.

---

## 5. Several systems at the same time

These rules work the same for four systems or eight:

1. One system owns an area. Another system changes it only after the owner agrees.
2. One task, one branch, one pull request. Aim to merge within three days. Split bigger work, with
   the unfinished part behind a switch that is off.
3. Only one system pushes to a branch. To move a task to another system: push everything, say so on
   the state page, then the other one runs `git fetch` and `git switch <branch>`.
4. Only one open pull request at a time changes packages (`package.json`, `package-lock.json`).
5. Shared files such as `messages/`, `prisma/schema.prisma` and the feature list change in small
   steps and get merged soon.

---

## 6. Conflicts

A conflict means two branches changed the same lines. The rules above make it rare; nothing makes
it impossible. Fix it on your branch, never on `main`:

1. `git merge origin/main` lists the files.
2. In each file, find `<<<<<<<`, `=======` and `>>>>>>>`. Keep what both sides need, and delete the
   marks.
3. `git add -A`, then `git commit`, run the checks again, and push.

For `package-lock.json`, take the one from `main` and rebuild it:

```powershell
git checkout origin/main -- package-lock.json
npm install
git add package-lock.json
```

If it is not clear which side is right, ask whoever made the other change. `git merge --abort`
goes back to before the merge.

---

## 7. Database changes

1. A migration only adds. Never edit or delete one that is in `main`; add a new one.
2. Take the latest `main` just before you create it. Its time stamp must be later than the newest
   folder in `prisma/migrations`.
3. If `main` got a newer one before your merge, rename yours to a later time stamp. This is allowed
   only while yours is not in `main`.
4. Test it on a local database of its own (section 3). Never run it against the live database: the
   merge does that.

---

## 8. Going live, backups and versions

**Before a merge that changes the app or the database:**

1. In Railway, take a manual database backup named `before-<wave or change>-<date>`, and see it in
   the list.
2. Mark the version that is live now:
   ```powershell
   git fetch origin
   git tag live-before-shop-filter-2027-01-15 origin/main
   git push origin live-before-shop-filter-2027-01-15
   ```

**Backups that are kept:** Railway makes one every day and deletes it after 6 days. Of the manual
ones, keep the newest 6. The owner approves deleting the oldest, and only after the new one is in
the list. A new branch, or a pull request that changes only documents, needs no backup.

**If a release is bad:** redeploy the previous deployment of web and worker in Railway, then follow
`docs/runbooks/release-rollback.md`. Tags are never moved or deleted.

**Version numbers:** each named release gets a tag `vMAJOR.MINOR.PATCH` and a GitHub Release with a
short list of changes. The launch is `v1.0.0`. A new feature raises the middle number, a fix the
last one, and a big change that customers must learn the first one. The names v1.1 to v3.4 in the
plans are groups of features, not releases.

**Later:** a staging copy will be added between `main` and customers. Until this guide says so,
merging into `main` is going live.

---

## 9. Never do this

- Push to `main`, or force-push any shared branch.
- Copy code between computers by USB, OneDrive, chat or email.
- Commit a `.env` file, a password, a key or customer data. This repo is public.
- Use the live database for building or testing.
- Build in the main folder, or on a branch that is already merged.
- Run `scripts/ci-environment.cjs` on a computer. It overwrites the env files.
- Run `npm install-scripts approve` on one computer. It changes `package.json` for everyone.

---

## 10. Rules for Claude

Claude on one computer cannot see the branches, notes or memory of another. On every system:

1. At the start: `git fetch --prune`, update the main folder with `git pull --ff-only`, read
   `docs/systems/RULES.md` and this system's page there, then its `state/` page in `bodhinox-docs`.
2. Follow section 4 in order. Branch from `origin/main`, never from an old local branch.
3. Check open pull requests for the same files before editing, and tell the user about an overlap.
4. Before running the app, the worker, a migration or a database test, check that every database
   address in the env file is `127.0.0.1`. If not, stop and tell the user.
5. Push as soon as there is a first commit.
6. If a conflict is not obvious, stop and ask.
7. On Systems C and D and on any new system, the owner approves each merge.
8. The task is not finished until step 10 is done: after the merge, delete the worktree and its
   branch without being asked, and update the state page. Do this only when the worktree is clean
   and its branch is in `main`; otherwise tell the user what it still holds. At the start of a
   session, tell the user about any worktree left from finished work.
9. A rule goes into this file or `docs/systems/` through a pull request, not into local memory.
