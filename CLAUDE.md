# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with
code in this repository.

## What This Project Is

Sapcast is a maple sap tapping advisor. It uses browser geolocation and
the Pirate Weather API to analyze 7-day freeze-thaw cycles and recommend when
to tap sugar maple trees. It runs as a Cloudflare Worker (TypeScript, no
build step — Wrangler handles transpilation).

## Commands

```bash
npm run dev          # Local dev server via wrangler
npm run deploy       # Deploy to Cloudflare Workers
npm test             # Run all tests (vitest run)
npm run test:watch   # Run tests in watch mode
npx vitest run src/scoring.test.ts  # Run a single test file
```

## Setup

Requires a `.dev.vars` file (copy from `.dev.vars.example`) with a Pirate
Weather API key. KV namespace IDs in `wrangler.jsonc` must be set for caching.

## Architecture

The app is two TypeScript source files (Wrangler transpiles them — no build
step):

- **`src/index.ts`** — Cloudflare Worker entry point. Handles the `/api/forecast`
  endpoint (fetches weather, scores days, caches in KV with 3h TTL) and serves
  the inline HTML/CSS/JS frontend for all other routes. The frontend uses
  browser geolocation and vanilla JS (no framework).

- **`src/scoring.ts`** — Pure scoring logic, fully unit-tested. Exports
  `scoreDay` (rates a day as excellent/good/fair/poor based on temperature
  thresholds), `findBestWindow` (finds longest consecutive run of good+ days),
  and `generateRecommendation` (produces a typed recommendation message).
  Domain types (`Rating`, `ForecastDay`, `BestWindow`, `Recommendation`) are
  also exported from this module.
  Season timing lives here too: `getSeasonInfo` interpolates opens / tap-by /
  season-end dates from latitude, `getSeasonContext` places today in a phase
  (`off_pre`, `early_shoulder`, `in_season`, `late_shoulder`, `off_post`), and
  `applySeasonContext` adjusts the forecast recommendation for that phase —
  the calendar is a prior, and the forecast can override it inside the
  shoulder bands.

All temperatures are in Celsius. The scoring thresholds are exported constants
at the top of `scoring.ts`.

## Sap Collection Log

Daily sap collection is tracked in `data/sap-collection.csv`. Columns:
`date, temp_low_c, temp_high_c, rating, buckets_collected, notes`

- `buckets_collected` is in full-bucket equivalents (e.g. two 3/4 buckets = 1.5)
- `notes` should include actual liters collected when known
- When the user mentions collecting sap, update this file with today's date and the amounts they provide

## Testing

Tests live alongside source (`src/scoring.test.ts`). Only the pure scoring
logic is tested; the Worker handler is not. Tests use Vitest with TypeScript.

## Agent skills

### Issue tracker

Issues live in GitHub Issues on `grantlucas/sapcast`, used through `gh`. See `docs/agents/issue-tracker.md`.

### Triage labels

The five default triage labels, each named after its role (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.
