# AI follow-ups left after the managed-AI and Instagram AI work (6 Dec 2026)

Everything else from the managed-AI programme (PR #123–#131) and Instagram AI Phases 1–3 (PR #133–#135) is merged and live. These items were noted but not built (item 6 added with Khaga Support, 7 Dec 2026). Updated 22 Dec 2026: items 1 and 4 are done and items 2 and 3 need only the owner; items 5 to 7 are open.

## 1. Stale Gemini line on AI → Setup: done (fix-l, wave 31)
- The setup texts and the Gemini error messages no longer name a server variable, in all five languages. Gemini still runs on the server key.

## 2. Worker connection-pool message: owner action
- What: the worker logs at every start: `[worker] lane slots leave no spare connection for the scheduler and heartbeat { needed: 6, pool: 5 }`.
- Fix: the owner sets `DB_POOL_SIZE=6` on the worker service in Railway, then checks that the next worker start no longer logs it. Steps: `docs/deployment/railway.md`, "AI housekeeping (fix-l)".

## 3. Per-plan token caps for Bodhinox AI: already wired, owner sets the numbers
- The limit is read from the plan (`ai_tokens_monthly`); no migration or code is needed (checked in fix-l, `src/lib/ai/plan-token-limit.integration.test.ts`). It is unlimited on every plan until the owner sets it.
- Owner: Platform > Plans > the plan > "AI tokens this month", publish, then move the existing subscribers to the new version.

## 4. Automatic OpenRouter price refresh: done (fix-l, wave 31)
- A daily worker job (`src/lib/ai/price-refresh.ts`) applies moves of up to half and holds larger ones for approval on Platform > AI prices. Costs already stored never change.

## 5. Dependabot alerts on main (9)
- What: GitHub reports 9 vulnerabilities on main. Open Dependabot PRs: #83 (cross-spawn), #82 (cross-spawn in /mcp-server), #40 (hono in /mcp-server).
- Needs: review each alert, merge or replace the Dependabot PRs, run the full checks.
- Size: small to medium.

## 6. Khaga Support usage on the platform key
- What: Khaga (the in-product Support assistant) answers on the platform chat key (`platformAiRuntime('chat')`), never a workspace's key or credits, and writes no `ai_usage_log` row. Its only bounds are 30 answers per member and 150 per workspace per hour (`src/lib/rate-limit.ts`, `khagaUser` / `khagaAccount`). The platform's AI spend for Support is therefore not visible anywhere.
- Needs: record Khaga calls (tokens and cost, no content) against the platform, show them in super admin → AI usage next to the other platform costs, and decide whether the hourly limits or a daily platform cap should change once real traffic is known.
- Size: small to medium; after Khaga Support is live (V1 P2, PR C1–C3).

## 7. Optional AI check for WhatsApp spam (left out of spam-a)
- What: spam protection (`WHATSAPP_SPAM_PROTECTION_ENABLED`) ships with three plain rules: links from unknown numbers, blocked words and repeated text. The master plan also asks for an optional AI check, off by default and within the AI usage limits. It is not built; only the reason code `ai` and its label exist.
- Needs: a switch per workspace, off by default; a queued job after the message is stored (never inside the inbound transaction), under the same exemptions as the rules; a reservation in the AI budget; no customer text in logs; and a decision on what the bots do while the check runs.
- Size: medium.

## Also open (owner actions, not code)
- Super admin → AI keys: the Embedding model is saved but switched Off. Turn it on (reason + Save).
- Knowledge document "Plans and pricing" has an unfilled free-trial placeholder.
- Real Instagram DM test after Phases 1–3 (DM @bodhinoxconnect from a second account; reply to a story).
- Clear the old per-workspace embeddings keys from `ai_configs.embeddings_api_key` around 20 Dec 2026 (design: two weeks after the cutover).
