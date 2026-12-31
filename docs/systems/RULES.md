# Rules for every system

**Last updated:** 31 December 2026, 11:10 IST

| Date | Change |
|---|---|
| 31 December 2026 | New model rules, see [Models](#models). Haiku writes handoffs. Opus high only when asked for. |
| 25 December 2026 | Daily sync steps for work in progress added to SYNC.md. Code maps and ponytail work on every system. |
| 25 December 2026 | Rules moved here from `bodhinox-docs`. Systems named Alpha, Bravo, Charlie, Delta. |

These rules and [team-workflow.md](../team-workflow.md) in GitHub `main` are the only ones. If a note, memory or older file differs, `main` wins. Code and security rules are in `CLAUDE.md` and `AGENTS.md`.

| System | Name | Page |
|---|---|---|
| A | Alpha | [a-alpha.md](a-alpha.md) |
| B | Bravo | [b-bravo.md](b-bravo.md) |
| C | Charlie | [c-charlie.md](c-charlie.md) |
| D | Delta | [d-delta.md](d-delta.md) |

Commands and branch names use the letter: `/system c`, `c/feat/login`. The next systems are Echo, Foxtrot, Golf and Hotel.

## Where things are

| What | Where | How it changes |
|---|---|---|
| Rules | `docs/systems/` and `docs/team-workflow.md` in `bodhinox_chat` | Pull request, approved by the owner |
| Status, handoffs, waves, features | `bodhinox-docs` folder in your user folder | The plugin uploads it after each turn |
| Models, compacting, dashboards | `bodhinox-usage` plugin | New plugin version; installs by itself |

## Start of a task

1. The plugin has fetched `main` and says when rules changed. Read this file and your system's page with `git show origin/main:docs/systems/<file>`, so an old branch never gives old rules.
2. Read `state/system-<letter>.md` in `bodhinox-docs`, then only the wave and feature page it names.
3. Check that page against Git: branch, last commit, pull request. If they differ, Git is right; correct the page first.
4. Build only what the owner has started. A pause in `PROJECT.md` or `state/` counts.

Before a new task in the same chat, and before every merge: `git fetch origin`, then `git log -1 --format=%h origin/main -- docs/systems docs/team-workflow.md`. Read the rules again only if that commit is new to you.

## While working

1. Update the feature page after every finished step: **done with proof** (commit, pull request, test result), **left**, **next step**.
2. Nothing is "done" without proof. Not checked means: write "not checked".
3. Write each owner decision under Decisions, with the date.
4. Finish a wave: put its features in `WAVE.md`, delete the feature pages, update the version page and `PROJECT.md`. Building a wave also needs `BUILDING.md` in `bodhinox-docs`.
5. Edit only your own system's state page and the waves you are building.
6. Once a day and before every merge, do [In the middle of work](SYNC.md#in-the-middle-of-work): push your branch, bring `main` into it, update the main folder, delete merged branches.

## Models

The same on every system. The `bodhinox-usage` plugin (1.0.24 or newer) holds them and picks the worker.

1. Haiku, medium or high effort: small regular work without coding, handoff notes and everything else that is not coding.
2. Sonnet, medium effort only: low to medium coding.
3. Opus, low effort: medium to complex coding.
4. Opus, medium effort: hard, complex, security and the most important work, and every review.
5. Never Fable, and never Opus at high effort or above, unless the owner or developer asks for it in the chat.

If a worker fails once, the next stronger one takes the job. These replace every older model rule, also in wave and feature pages: "Guardian" there now means Opus at medium effort.

## Tokens

1. Read a file once. Of `team-workflow.md`, read only the section you need.
2. Do short work yourself: every helper start costs a full startup. Group small jobs.
3. Stay in the same chat for a whole wave. At 250,000 tokens: finish the step, save the pages, compact, read the state, wave and feature pages again, go on.
4. New chat only for a finished wave or unrelated work. `/handoff` does it.
5. The plugin says which worker fits which job, by the rules in [Models](#models).
6. Ponytail (lite) for all code. Ask the Graphify code map before searching code. The plugin installs both and keeps the maps up to date; a worktree uses the main folder's map.

## Code and release

1. Follow [team-workflow.md](../team-workflow.md): one branch and one pull request per change, from a fresh `origin/main`. Never push to `main`, never force-push. After the merge, delete the worktree and its branch.
2. Look at open pull requests for the same files first.
3. Every new feature is behind a switch that is off.
4. Merge only when all checks are green, the review is clean, a database backup exists and a `live-before-...` tag is pushed. Then confirm on Railway that web and worker both run it. A change to documents only needs no backup or tag.
5. One merge at a time across all systems. Merging without asking is allowed only where the owner said so for that work. On Charlie and Delta the owner approves each merge.
6. Database backups: Railway makes one every day and deletes it after 6 days. Before each wave or other release, also take a manual one named `before-<wave or change>-<date>` and see it in the list. Then keep only the 6 newest manual ones; the owner approves deleting the oldest. A new branch alone needs no backup.
7. Ask first for keys, Railway, Meta or Razorpay settings, spending money, and deleting data.

## Changing a rule

1. Any system may propose it. Branch, edit the one right file, and update **Last updated** and the change table above (keep the newest 10 rows).
2. The owner approves the pull request. After the merge every system gets it at its next chat start.
3. Never keep a dated copy or a rule in local memory. Git has every older version: `git log -p -- docs/systems`.

## Public repos

`bodhinox_chat` and `bodhinox-docs` are public. Never write there: keys, passwords, customer names or numbers, costs, or a security problem that is not fixed yet. Tell the owner those in the chat.
