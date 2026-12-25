# Bring a system in line with `main`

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
