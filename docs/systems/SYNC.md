# Bring a system in line with `main`

| Your case | Use |
|---|---|
| You are building something now | [In the middle of work](#in-the-middle-of-work) |
| The laptop has older work, or was away for a while | [Full clean-up](#full-clean-up), once |

## In the middle of work

For every system. Do this once a day, before asking for a merge, and when the owner says "sync". First finish the step you are on. Keep this order: **your work is saved on GitHub before anything else changes.**

**1. Save and push your branch.** In the worktree of the task:

```powershell
git status
git add -A
git commit -m "feat(shop): what is done so far"
git push -u origin HEAD
```

Before `git add`, check that no `.env` file, key or customer data is listed. If this shows branch `main`, stop: make a branch first with `git switch -c <letter>/<type>/<task>`.

**2. Bring the latest `main` into your branch.**

```powershell
git fetch origin --prune
git merge origin/main
```

Fix a conflict here, on your branch, with [team-workflow section 6](../team-workflow.md#6-conflicts). If packages changed, run `npm ci`. If migrations changed, run `npm run setup:local`; your own new migration must be later than the newest one from `main`.

**3. Check and push again.** Run the tests of the files you changed, or all checks if you are about to ask for the merge. Then `git push`.

**4. Update the main folder.** In `bodhinox_chat`:

```powershell
git switch main
git pull --ff-only
```

If Git refuses, the folder holds work that belongs on a branch. Save it there; never reset it.

**5. Delete what is already merged.** For each local branch other than `main` and the one you work on:

```powershell
gh pr list --state merged --head <branch> --json number,headRefOid
git rev-parse <branch>
```

Delete it only when a merged pull request is listed, its `headRefOid` is the same commit as the branch, and its worktree is clean:

```powershell
git worktree remove ..\bodhinox_chat_worktrees\<task>
git branch -d <branch>
```

Same commit, but Git refuses `-d` because the pull request was squash merged: `git branch -D <branch>` is allowed. In every other case keep the branch and tell the owner. Never delete a branch with an open pull request, unpushed commits or somebody else's work, and never the branches a system page says to keep. Branches on GitHub are not cleaned by hand; GitHub deletes its own copy after a merge.

**6. Prove it and report.**

```powershell
git merge-base --is-ancestor origin/main HEAD; $LASTEXITCODE
git -C <main folder> rev-parse main origin/main
```

The first, in the worktree, must print `0`: your branch has all of `main`. The second must print the same commit twice. Report in four lines: pushed branch and commit, conflicts, tests, deleted branches. Write the branch and commit on the feature page.

**This does not put your work into `main`.** That happens only through a pull request, one at a time ([team-workflow section 4](../team-workflow.md#4-build-a-feature-start-to-finish), steps 7 to 10). After it, every other system does this section on its own branches.

## Full clean-up

For a system that has older work on it, or was away for a while. Do the steps in order and report after each one. Never print a key or password.

1. **Name.** The letter follows the work on this laptop: phone apps C, AI Calling Agent and Book_App D. If the plugin shows another letter, ask the owner to type `/system <letter>`.
2. **Look only.** In every Bodhinox folder: `git fetch --prune`, then list the current branch, uncommitted and untracked files, stashes, worktrees, local branches and unpushed commits. Say if an env file has a database address that is not `127.0.0.1`, without showing it.
3. **Save.** Look through unfinished work for keys and customer data. Commit it on its own branch, never on `main`, and push it. Put everything else that is only on this laptop (stashes, unpushed branches, notes) into `bodhinox-local-backups` in the user folder, as `git bundle` files or copies, and check each one opens.
4. **Main folder.** When it is clean: `git switch main`, `git pull --ff-only`, `npm ci`. It must match `origin/main` exactly. If `main` has local commits, put them on a branch first and ask.
5. **Practice database.** `npm run setup:local -- --replace` (team-workflow section 3).
6. **Sort every branch** into one table: already in `main`, to finish, or to drop. A squash merge does not count as merged for Git, so also check its pull request and compare the files.
7. **Finish what is worth keeping.** Merge `origin/main` into the branch, fix conflicts there, run the checks, open or update the pull request. Then wait for the owner and for your turn: one merge at a time across all systems.
8. **Clean up.** Delete a worktree and branch only when its work is in `main`, or the owner agreed to drop it and step 3 saved it. `bodhinox_chat_worktrees` ends empty.
9. **Status.** Write the real state on this system's page in `bodhinox-docs/state/`.

**Release freeze:** no merges that change the app from 29 December 2026 to 1 January 2027. Steps 1 to 6 are allowed.
