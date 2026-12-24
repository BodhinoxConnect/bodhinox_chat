# Working from several computers (Systems A, B, C and D)

| System | Work |
|---|---|
| A | All waves except the calling agent and the phone apps |
| B | Helps A, on a wave the owner names |
| C | AI Calling Agent |
| D | Android and iPhone apps |

Where each one is now, the plans and the rules for Claude: the `bodhinox-docs` folder in
your user folder (`BodhinoxConnect/bodhinox-docs`). Steps below that say "both computers"
mean all of them.

GitHub (`BodhinoxConnect/bodhinox_chat`) is the only place the computers share code.
Nothing syncs by itself: you **push** from the computer you worked on and **pull**
on the other one. Follow the steps below exactly and you will not get conflicts.

> **Repository moved (2026-12-09):** the repo now lives in the `BodhinoxConnect`
> organization (Bodhinox enterprise). On each computer run once:
> `git remote set-url origin https://github.com/BodhinoxConnect/bodhinox_chat.git`.
> Since 2026-12-09 the company account `bodhinoxtech` (owner of the organization and the enterprise) is the account to work and push with on both computers. `UDAY368` is no longer used; its past commits stay as they are.

> **Why `main` is special:** every push to `main` runs CI ("Bodhinox validation"),
> then applies **production** Prisma migrations, then Railway deploys. Never commit
> or push directly to `main`. It changes only by merging a green pull request.

---

## 1. One-time setup on a new computer

1. Install **Git** and **Node.js 24** (the project needs `>=24.11.0 <25`). Both
   computers must use Node 24, otherwise `package-lock.json` drifts.
   ```powershell
   winget install --id OpenJS.NodeJS.24
   node -v   # must print v24.x
   ```
2. Tell git who you are (same values on both computers):
   ```powershell
   git config --global user.name "Bodhinox"
   git config --global user.email "363076642+bodhinoxtech@users.noreply.github.com"
   ```
3. Clone and install:
   ```powershell
   git clone https://github.com/BodhinoxConnect/bodhinox_chat.git E:\bodhinox_chat
   cd E:\bodhinox_chat
   npm ci
   cd mcp-server; npm ci; cd ..
   ```
4. Create the env files by hand (they are git-ignored and never come from GitHub):
   `.env.local`, `.env.test`, `.env.test.docker`, and `mcp-server\.env` if you run
   the MCP server. Copy values from the other computer or from Railway. **Copy only
   these files.** Never copy code or `*.example` files between computers.
   The database URLs use `sslrootcert=<absolute path>`. That path is different on
   each computer: point it at this checkout's `deploy\railway-postgres-ca.crt`
   (URL-encoded, e.g. `E%3A%5Cbodhinox_chat%5Cdeploy%5Crailway-postgres-ca.crt`).
   A path copied from the other computer makes every database connection fail.
5. The first `git push` opens a browser window to sign in to GitHub (Git Credential
   Manager). After that it is remembered.

### Setup troubleshooting

- **`npm run typecheck` crashes with "heap out of memory" / exit code 134.** The
  project is large; on a computer with 8 GB RAM give Node more memory first:
  `$env:NODE_OPTIONS="--max-old-space-size=8192"; npm run typecheck`.
- **`npm warn install-scripts ... not yet covered by allowScripts`.** Newer npm (11.19+)
  skips some packages' install scripts. The app still works (argon2, esbuild and the
  Prisma engines ship prebuilt binaries). Do **not** run `npm install-scripts approve`
  on only one computer, because it edits `package.json`. If needed, change it once in its
  own PR. Run `npx prisma generate` if Prisma types are missing.
- **`node -v` still shows an old version.** Close and reopen the terminal (or VS Code)
  after installing Node.

---

### Claude on a new computer

Run these one after another and sign in as `bodhinoxtech`:

```powershell
gh auth login
```

```powershell
gh auth setup-git
```

```powershell
claude plugin install bodhinox-usage --marketplace BodhinoxConnect/bodhinox-usage
```

Then start a Claude session in this repo and type `/system a` (or b, c, d). It names the
computer and takes old model rules out of its Claude settings, with a copy of every
changed file. From the next session the plugin brings the rules and project documents by itself.

---

## 2. Every time you sit down at a computer

```powershell
cd E:\bodhinox_chat
git status                 # must say "nothing to commit, working tree clean"
git checkout main
git pull
npm ci                     # only if package-lock.json changed in the pull
```

If `git status` is **not** clean, you left work here last time. Commit it to its
branch and push it (section 4) before you do anything else.

---

## 3. Start a change: one branch per change

```powershell
git checkout main
git pull
git checkout -b fix/short-description     # or feat/..., chore/..., docs/...
```

Branch name prefixes used in this repo: `feat/`, `fix/`, `chore/`, `docs/`, `ui/`.

---

## 4. Save and push (always before leaving the computer)

```powershell
git status                       # read the list, and check nothing unexpected is there
git add -A
git commit -m "fix(inbox): what changed and why"
git push -u origin HEAD
```

Before you commit, check `git status`:
- No `.env*` file should appear. They are ignored; if one shows up, stop.
- No `*.example`, `.dockerignore`, or other config file should appear unless you
  meant to change it. If one shows only because of line endings or an old copy, undo
  it with `git restore <file>`.

Work isn't finished? Push it anyway as a work-in-progress commit:
`git commit -m "wip: ..."`. Unpushed work is invisible to the other computer.

---

## 5. Continue the same branch on the other computer

```powershell
git fetch
git checkout fix/short-description
git pull
```

Work, then push again (section 4). Back on the first computer, run `git pull` on that
branch before you touch it.

**Golden rule:** only one computer has unpushed work on a branch at a time.
Push before you switch, pull after you switch.

---

## 6. Open a pull request (PR)

1. Run the checks locally first:
   ```powershell
   npm run typecheck
   npm run lint
   npm run test:unit
   npm run build
   ```
2. Push the branch (section 4). On GitHub, click **Compare & pull request**
   (base: `main`). Fill in the PR template: Summary, What changed, Test plan.
3. Wait for the **Bodhinox validation** checks to go green. If one fails, fix it
   on the same branch and push again. The PR updates by itself.
4. If GitHub says **"This branch has conflicts"**, see section 8.

---

## 7. Merge the PR and update both computers

1. On GitHub, click **Merge pull request** only after all checks are green.
   Merging deploys to production (migrations, then Railway).
2. Click **Delete branch** on GitHub.
3. On **both** computers:
   ```powershell
   git checkout main
   git pull
   git branch -d fix/short-description     # delete the local copy
   git fetch --prune                       # forget deleted remote branches
   npm ci                                  # if package-lock.json changed
   ```

---

## 8. If a conflict happens anyway

A conflict means the same lines were changed in two places. Bring `main` into your
branch and fix it there, never on `main`:

```powershell
git checkout fix/short-description
git fetch
git merge origin/main
```

Git lists the conflicted files. Open each one, find the `<<<<<<<`, `=======` and
`>>>>>>>` markers, keep the right code, and delete the markers. Then:

```powershell
git add -A
git commit            # accept the default merge message
git push
```

For `package-lock.json` conflicts, don't edit by hand. Take `main`'s version and
reinstall:

```powershell
git checkout origin/main -- package-lock.json
npm install
git add package-lock.json
git commit
```

Stuck mid-merge and want to start over: `git merge --abort`.

---

## 9. Never do this

- Never `git push` to `main` directly, and never use `git push --force` on `main`.
- Never copy project folders or code files between computers (USB, OneDrive,
  Google Drive, Dropbox). Only GitHub moves code.
- Never commit `.env*` files or paste secrets into code, commits or PRs.
- Never run `npm install <pkg>` on one computer and forget to push
  `package.json` and `package-lock.json`.
- Never edit an already-deployed Prisma migration. Add a new one instead.
- Never run `scripts/ci-environment.cjs` locally. It overwrites your env files.

---

## 10. Rules for Claude Code on every computer

Claude Code runs on all computers with the same GitHub and Claude account, so
each computer's Claude cannot see the other's local branches, worktrees, notes or
memory. GitHub is the only shared state. Claude on every computer must:

1. **Start from GitHub, not from the local copy.** Before any branch, run
   `git fetch --prune` and branch from a fresh `origin/main`. A
   local `main` or old local branch may be days behind.
2. **One change, one new branch, one PR.** Never continue a branch the other
   computer may still be pushing to unless the user says so; if you do, `git pull`
   first. Never reuse a branch whose PR is already merged.
3. **Check for overlap before editing.** Run
   `gh pr list --repo BodhinoxConnect/bodhinox_chat --state open` and look at the open
   PRs' files. If one already touches the same files, tell the user and wait, or
   build on that branch, instead of editing the same lines in parallel.
4. **Push early and often.** Push the branch as soon as it has a first commit, and
   open the PR (draft is fine) so the other computer can see the work in progress.
5. **Before merging, bring in `main`:** `git fetch; git merge origin/main` on the
   branch, rerun the checks, push, and merge only after CI is green. If a conflict
   is not obvious, stop and ask the user. Never `--force` push a branch the other
   computer has pulled, and never push to `main`.
6. **Prisma migrations:** both computers may add migrations at once. Pull
   `main` right before creating one, give it a timestamp later than every folder in
   `prisma/migrations` on `origin/main`, and if `main` gained a newer migration before
   your PR merges, rename yours to a later timestamp (only while it is not deployed).
7. **GitHub account:** work as `bodhinoxtech`, the active `gh` account on both
   computers (`gh auth switch --user bodhinoxtech`, then `gh auth setup-git`), so
   plain `gh` and `git push` use it. Never print or save its token.
8. **After a merge:** on this computer, `git switch main; git pull`, delete the
   merged local branch, and say so. The other computer pulls when it next starts.
9. **Shared rules live in the repo.** Each computer's Claude memory is local and is
   not synced. Code and security rules go in `CLAUDE.md` or this file through a PR.
   Working rules, plans and status go in `bodhinox-docs`, not only in memory.

---

## Quick reference

| Moment | Command |
| --- | --- |
| Sit down | `git checkout main; git pull` |
| New change | `git checkout -b fix/name` |
| Leave the computer | `git add -A; git commit -m "..."; git push -u origin HEAD` |
| Continue elsewhere | `git fetch; git checkout fix/name; git pull` |
| After a PR is merged | `git checkout main; git pull; git branch -d fix/name` |
| Lock file changed | `npm ci` |
