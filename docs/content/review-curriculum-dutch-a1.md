# Review — Dutch A1 foundations module (`curriculum-dutch-a1-foundations.json`)

**Status:** approved (AI self-review, no human review)
**Reviewed by:** Freebuff coding agent (Buffy)
**Date:** 2026-12-15

## Scope

The first Dutch course module, at parity with the German A0 foundations module:
6 scenarios (2 × daily_life/food, 2 × official/documents, 2 × travel/travel),
55 vocabulary rows, 60 starter phrases and 8 grammar points (4 A0 + 4 A1).
Every row carries `target_lang: "nl"`; scenario ids are namespaced `nl_*`.

## Gate

- `node scripts/audit-curriculum.mjs --file=docs/content/curriculum-dutch-a1-foundations.json`
  → scenarios 6 · vocabulary 55 · phrases 60 · grammar 8 · 0 errors.
- `node scripts/load-curriculum.mjs --file=docs/content/curriculum-dutch-a1-foundations.json --dry-run`
  validates locally and writes nothing.

## Round 1 — defects found and fixed

- `de/het` articles were rejected by the German-only column contract. Fixed by
  making the audit and `DB_SCHEMA` target-language aware: `target_lang` is an
  optional row column (absent = `de`), and Dutch rows accept `de` / `het`.
- Example Arabic in the spelling rule quoted Latin letters. Replaced with an
  Arabic-only sentence.
- Scenario ids collided with German ids. Prefixed every id with `nl_`.

## Round 2 — zero defects

No errors from the audit and no German/Dutch mix-ups in the row-by-row pass.
A human speaker should spot-check first: the `de`/`het` choice for every noun,
the `u` register in official/shop scenes, and natural Moroccan/MSA Arabic in the
translations.

## Remaining before Dutch can go live

1. Owner runs the loader with `CONTENT-LOAD-AUTHORIZED: curriculum-dutch-a1-foundations.json`
   so the rows reach production D1.
2. Target-language routing (worker + client), Dutch roleplay plans/anchors, the
   Dutch deterministic checker, `nl-NL` speech and the 20-replay QA set.
3. Flip `nl.available` in `src/lib/i18n/languages.ts` and `nl.shipped` in
   `cloudflare-ai-chat.js` in the same commit that turns Dutch on.
