# Contributing to Bodhinox Chat

Read AGENTS.md and the installed Next.js guides before changing framework behavior. Original attribution remains in LICENSE and README.md.

Use Node24, npm, TypeScript, React and the existing UI components. Application data uses Prisma/PostgreSQL with constrained app/auth/worker roles. Every domain query runs inside withTenant; user_id is historical audit identity and account_id is the tenancy boundary. Current role comes from active membership and a live session.

Use additive Prisma migrations. Do not edit deployed checksums. Database tests use a separate test database, never production. scripts/ci-environment.cjs overwrites local env files and is intended only for disposable CI.

Preserve fixed resource/query/RPC contracts; never expose arbitrary tables, raw SQL, worker flags, system credentials, provider tokens or password hashes through a browser API. Require JWT/currentmembership/role and mutation-origin/CSRF checks before external actions.

Queue background tasks before acknowledging them. Outbound intents and inbound stage checkpoints prevent blind re-sends after ambiguous outcomes; surface reconciliation instead of automatically clearing those records. Keep customer content and secrets out of logs.

## Translations

Interface text lives in messages/*.json, never in components. A new English key needs its text in en, es, ko, pt and hi in the same pull request; src/i18n/messages.test.ts fails without them. A text that customers receive, or that is saved into something they receive, stays in English: add its key to HI_KEEP_ENGLISH in src/lib/i18n/coverage.ts instead of translating it into Hindi. Check with `npm run i18n:coverage -- hi --check` and use the words of docs/i18n/hi-glossary.md. Leave the other eight Indian languages (te, ta, kn, ml, mr, bn, gu, pa) alone, except when you delete or rename an English key, change its placeholders or add it to HI_KEEP_ENGLISH: then run `npm run i18n:fill -- prune`. More in docs/i18n/README.md.

Screens that mirror in Arabic (RTL_SCOPE in scripts/lint/physical-classes.mjs) use logical classes: ms/me, ps/pe, start/end, border-s/e, rounded-s/e, text-start/end. ESLint refuses ml-2, left-0, text-left and the like there. See "Right-to-left" in docs/i18n/README.md.

## Checks

Validate with npm run typecheck, npm run lint, npm test -- --maxWorkers=1, and npm run build. Add meaningful security, durability and tenancy tests for behavior changes. Update the feature inventory and deployment runbook as behavior changes.
