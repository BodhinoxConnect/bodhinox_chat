# New automation window: simpler redesign (plan, not built)

Status: plan for the user's OK. No code yet. Same features, same templates, same create paths; only the layout, the wording and the motion change. Text and button sizes stay as they are.

## What is wrong today

- Five things compete on the first screen: the channel switch, the AI banner, a category sidebar, search, and two template sections.
- Every template card has three actions (a "Flow" badge, Details, Use this), so the grid reads as a list of buttons.
- "Start from scratch" is buried as the first card of "More templates".
- Instagram's guided setups (Auto-DM etc.) only show when you switch to the Instagram tab, and nothing says they exist.
- The blank rule and blank sequence options are hidden on the scratch page.

## The new first screen (one decision: how do you want to start?)

```
┌ New automation ───────────────────────────── [WhatsApp | Instagram] ✕ ┐
│                                                                        │
│  How do you want to start?                                             │
│  ┌──────────────────┐ ┌──────────────────┐ ┌──────────────────┐        │
│  │ ✨ Describe it    │ │ ▦ Use a template │ │ + Start blank     │        │
│  │ AI drafts the     │ │ Ready-made flows │ │ An empty flow.    │        │
│  │ flow for you      │ │ you can edit     │ │ or a rule · seq.  │        │
│  └──────────────────┘ └──────────────────┘ └──────────────────┘        │
│                                                                        │
│  Popular                                                 See all  →    │
│  [ Chat with AI ] [ Book a meeting ] [ Answer with AI ] [ Collect … ]  │
└────────────────────────────────────────────────────────────────────────┘
```

1. **Header:** the title, with the channel switch at its right (one row less). It remembers the last channel (already built).
2. **Three big start cards:** Describe it (AI), Use a template, Start blank. On Instagram the first card becomes **Guided setup** (Auto-DM links, Grow followers, Story leads), because AI drafts WhatsApp flows only.
3. **Popular:** one row of four compact template cards. The whole card is the button and opens its details, where **Use this** sits. The "Flow" badge and the separate Details button go away.
4. **See all →** (or the Use a template card) opens the full gallery: the category list on the left, search at the top, every template. A Back link returns to the first screen.
5. **Start blank** asks only the name (prefilled "Untitled automation"; the channel is already chosen), with Create. A small "or a blank rule · sequence" link stays under it.

## Look and motion

- Start cards: 16px radius, soft tinted icon tile, a 2px lift and a stronger shadow on hover, a press scale of 0.985.
- Popular cards: icon, name, one line of description, nothing else.
- Opening: the cards fade and rise 6px, 30ms apart. Switching channel cross-fades the cards. Moving to the gallery or details slides 12px. All motion is off with reduced motion.
- 320px phone: the three start cards stack; Popular becomes a horizontal scroll row; the channel switch drops under the title.

## What does not change

The templates, AI drafting, guided setups, the create calls and their checks, and the Rules / Sequences tabs' short "name it and create" dialog.

## Files

- `src/components/automation/new-automation-dialog.tsx` (first screen, start cards, scratch step)
- `src/components/automation/automation-gallery.tsx` (the full gallery and the compact card), or wherever `AutomationGallery` lives
- `messages/{en,es,pt,ko}.json` (new labels: startTitle, describeIt, useTemplate, startBlank, popular, seeAll, guidedSetup)
- e2e specs that click "Start from scratch" or "Use this" (labels kept, so they should still pass; checked when System A runs them)
