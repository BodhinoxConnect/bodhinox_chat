# AI follow-ups left after the managed-AI and Instagram AI work (6 Dec 2026)

Everything else from the managed-AI programme (PR #123–#131) and Instagram AI Phases 1–3 (PR #133–#135) is merged and live. These items were noted but not built (item 6 added with Khaga Support, 7 Dec 2026).

## 1. Stale Gemini line on AI → Setup
- What: the Setup intro still says "Gemini uses the server-side GEMINI_API_KEY; other providers use your encrypted account key." It no longer matches the two-choice Setup (Bodhinox AI / Use my own provider).
- Where: `messages/en.json` key under the AI config section, `description` (around line 5489), plus the same key in `es.json`, `ko.json`, `pt.json`. The API error text in `src/app/api/ai/config/route.ts` and `src/app/api/ai/test/route.ts` is still correct and can stay.
- Size: small copy fix, 4 languages.

## 2. Worker connection-pool message (Railway setting)
- What: the worker logs at every start: `[worker] lane slots leave no spare connection for the scheduler and heartbeat { needed: 6, pool: 5 }`. It was already there before the AI work.
- Fix: either raise the worker's database pool size or lower the worker's lane slots, in the Railway variables of the worker service. This is a Railway settings change, so the owner decides and makes it (Claude does not change Railway settings).
- Size: one variable change, then check the next worker start logs.

## 3. Per-plan token caps for Bodhinox AI
- What: managed chat (Bodhinox AI) has no token limit numbers per plan yet. The Usage page shows "no limit".
- Needs: decide the numbers per plan (Free / Starter / Growth / Scale / Enterprise), then a plan-version migration and the entitlement wiring. Update `docs/billing-limits.md`.
- Size: medium; needs the owner's numbers first.

## 4. Automatic OpenRouter price refresh
- What: AI prices (super admin → AI prices) are entered by hand. The OpenRouter model list already has live prices (`src/lib/ai/openrouter-catalogue.ts`, cached 1 hour).
- Needs: a scheduled worker job that refreshes the stored prices from OpenRouter, with a change log and no change to past cost rows.
- Size: medium.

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
