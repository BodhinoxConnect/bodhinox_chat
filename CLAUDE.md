# Contributing to Bodhinox Chat

Read AGENTS.md and the installed Next.js guides before changing framework behavior. Original attribution remains in LICENSE and README.md.

Use Node24, npm, TypeScript, React and the existing UI components. Application data uses Prisma/PostgreSQL with constrained app/auth/worker roles. Every domain query runs inside withTenant; user_id is historical audit identity and account_id is the tenancy boundary. Current role comes from active membership and a live session.

Use additive Prisma migrations. Do not edit deployed checksums. Database tests use a separate test database, never production. scripts/ci-environment.cjs overwrites local env files and is intended only for disposable CI.

Preserve fixed resource/query/RPC contracts; never expose arbitrary tables, raw SQL, worker flags, system credentials, provider tokens or password hashes through a browser API. Require JWT/currentmembership/role and mutation-origin/CSRF checks before external actions.

Queue background tasks before acknowledging them. Outbound intents and inbound stage checkpoints prevent blind re-sends after ambiguous outcomes; surface reconciliation instead of automatically clearing those records. Keep customer content and secrets out of logs.

Validate with npm run typecheck, npm run lint, npm run test:all:local, and npm run build. test:all:local runs the unit tests in parallel, then the real-database tests (*.integration.test.ts, *.load.test.ts) on one worker against a disposable local Docker PostgreSQL built like CI's (scripts/test-db-local.cjs; credentials in the git-ignored .env.test.docker; `node scripts/test-db-local.cjs stop` removes it). npm run test:e2e:local runs the Playwright suite against that same local database (about 2 minutes; extra arguments pick specs). npm run test:all and npm run test:e2e do the same against the remote test database in .env.test and are far slower. CI runs unit tests in parallel, the real-database tests on one worker, and the Playwright suite in six shards (on pull requests and nightly on main, not on pushes to main), each as its own job with its own disposable database. While building, run only the tests for the files you changed, and run test:all:local once per change, before committing. Add meaningful security, durability and tenancy tests for behavior changes. Update the feature inventory and deployment runbook as behavior changes.

## Project documents and rules

The working rules are in `docs/systems/`: `RULES.md` for every system and one short page per system. Status and plans are in the `bodhinox-docs` folder in your user folder (GitHub: `BodhinoxConnect/bodhinox-docs`). Before work on a wave or feature read `docs/systems/RULES.md` and your system's page there (from `origin/main`), your page in `bodhinox-docs/state/`, then only the wave and feature pages it names. The `bodhinox-usage` plugin downloads the folder when a chat starts and uploads changes after each turn. If the folder is missing, run `git clone https://github.com/BodhinoxConnect/bodhinox-docs.git` in your user folder.

Older plans in `docs/superpowers/plans` are history. Where they differ from `RULES.md`, `RULES.md` wins; the security, tenancy and durability rules in this file always stay.

## All computers

Every system (A, B, C, D and any added later) and every developer follows docs/team-workflow.md; its section 10 is for Claude. GitHub `main` is the only shared copy of the code, and merging into it goes live. In short: update the main folder, branch from a fresh origin/main in a worktree, check open PRs for overlapping files, build and test on the local Docker database only (`npm run setup:local`), push early, merge origin/main into the branch before merging, never force-push or push to main, keep migration timestamps later than main's, and delete the worktree after the merge.

## Models

The same on every system; the `bodhinox-usage` plugin picks the worker.

- Haiku, medium or high effort: small regular work without coding, handoff notes and everything else that is not coding
- Sonnet, medium effort only: low to medium coding
- Opus, low effort: medium to complex coding
- Opus, medium effort: hard, complex, security and the most important work, and every review
- Never Fable, and never Opus at high effort or above, unless the user asks for it in the chat

## ponytail

Use the ponytail skill in lite mode for every coding task in this project: build what was asked, name a smaller option in one line and let the user pick, finishing every caller, test and fixture it touches. Do not let it shorten anything under the security, tenancy and durability rules above.

## graphify

This project has a knowledge graph at graphify-out/ with god nodes, community structure, and cross-file relationships.

Rules:
- When graphify-out/graph.json exists, run `graphify query "<question>"` before your first grep, search or source-file read for a codebase question, and put this rule in every subagent prompt that explores code. Read raw files only for lines the graph or an earlier read already located. Use `graphify path "<A>" "<B>"` for relationships and `graphify explain "<concept>"` for focused concepts. These return a scoped subgraph, usually much smaller than GRAPH_REPORT.md or raw grep output.
- If graphify-out/wiki/index.md exists, use it for broad navigation instead of raw source browsing.
- Read graphify-out/GRAPH_REPORT.md only for broad architecture review or when query/path/explain do not surface enough context.
- After modifying code, run `graphify update .` to keep the graph current (AST-only, no API cost).
- A committed graphify-out/graph.json is rewritten whole on every build, so a large diff to it in a pull request is expected. Do not flag it as churn or suggest skipping the graph rebuild or its hooks.
