# P5: what P4 still had that main does not (System B, 2026-12-25)

Branch `V1_UI_Change_P5`. It is one commit on top of main, so it holds everything in main plus the changes below, and nothing in main is undone.

- **What P5 adds:** `git diff origin/main...origin/V1_UI_Change_P5`.
- **Unlike P1 to P4, it can be merged whole.** It can also be taken screen by screen: the full list is in `LOCAL_VS_MAIN_2026-12-25.md`.

## What it adds

| Area | What | Real or sample |
|---|---|---|
| Settings | Shop group: Store, Selling, Customers, Other. `/commerce/settings` links land there | Real |
| Shop product page | Tapping a size that does not go with the colour changes the colour and says so | Real |
| Booking starter flows | Today, Tomorrow and Other date buttons | Real |
| Wording | 65 English texts and their translations | Real |
| Translations | All missing Hindi texts, and the missing daily texts in German, French, Chinese and Arabic. Written by AI, not read by a native speaker | Real |
| Sample screens | Companies, quotes, Instagram tools, lead routing, sales targets and more, each marked Preview | Sample |
| Documents and demo scripts | Plans, gap lists, seed scripts | Not part of the app |

No migration, no new package, no worker change.

## Decide before merging

- **Sample screens show made-up data.** Hide or leave out the ones customers should not see. Where main has the real feature, the sample shows only while its switch is off.
- **Sizes and colours:** main greys out a size that does not go with the colour. P5 keeps it open.
- **Store settings:** main has them on their own page. P5 moves them into Settings.

## Checked on System B

| Check | Result |
|---|---|
| Type check, lint, production build | Clean |
| Unit tests | 21,848 run on the merged code. The five that still failed were translations, now filled in and passing |
| Database tests | 5,402 passed in three parallel parts; five files that need the exact database name passed when run alone |
| Playwright | On GitHub all six parts ran. One test failed: it clicked the WhatsApp Settings shortcut that this branch removes. That test now checks only the moved address |

## Steps to bring main and the UI branch in line

1. **Open the pull request.** On GitHub, open a pull request from `V1_UI_Change_P5` into `main`.
2. **Wait for the green checks** (Bodhinox validation). Fix what fails on the same branch.
3. **If GitHub says main has moved on,** merge `origin/main` into the branch and push again. Never force-push.
4. **System A reviews** the three decisions above, then presses **Merge pull request**.
5. **Bring the merge back to System B,** in the UI folder:
   - `git fetch origin`
   - `git merge origin/main`
   - `npm install`
   - restart the local site; apply new migrations to the local database first if there are any.
6. **Check that both are the same:** `git diff --stat origin/main HEAD` prints nothing, and `git rev-list --count HEAD..origin/main` prints 0.
7. **Start the next change** from there. The next snapshot is P6.
