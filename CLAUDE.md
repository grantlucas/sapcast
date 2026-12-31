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

Code and docs use the domain terms in `GLOSSARY.md` (Source, Ensemble,
Conditions, Forecast, Day, Best Window, Recommendation, Season Info, Demo
Scenario); read it before naming things. The source is plain TypeScript
(Wrangler transpiles it, no build step), split into five modules:

- **`src/index.ts`**: Cloudflare Worker entry point. `/api/forecast`
  validates lat/lon, checks the KV cache (3h TTL), fetches the four Sources
  (Pirate Weather plus Open-Meteo's ECMWF, GEM and GFS), tolerates any of them
  failing, builds the Forecast with one `buildForecast` call and adds the
  current conditions and the cached flag. It also serves the inline HTML/CSS/JS
  frontend (vanilla JS, browser geolocation) and the hosted `/demo` page.

- **`src/forecast.ts`**: the Forecast module, the one entry point for building
  a Forecast. `buildForecast(sources, lat, conditions?)` Ensembles the named
  Sources, rates every Day, finds the Best Window, places today (the first
  Day's date) in the Season Context and returns the Forecast: Days, today's
  Day, per-Source temperatures, the reshaped Best Window, the Recommendation
  and the Season Info. Extend the pipeline here, not in a caller.

- **`src/weather.ts`**: parses each Source's raw response into daily
  highs and lows (`parsePirateWeatherDaily`, `parseOpenMeteoDaily`) and
  averages them per date (`ensembleDaily`).

- **`src/scoring.ts`**: the rules the Forecast module composes. `scoreDay`
  rates a Day from the thresholds exported at the top of the file,
  `findBestWindow` finds the longest run of good-or-better Days, and
  `generateRecommendation` produces the typed Recommendation. Season timing
  lives here too: `getSeasonInfo` interpolates opens / tap-by / season-end
  dates from latitude, `getSeasonContext` places today in a Season Phase, and
  `applySeasonContext` adjusts the Recommendation for it. The calendar is a
  prior, and the forecast can override it inside the Shoulders.

- **`src/demo.ts`**: the Demo module. Holds the seven Demo Scenarios, their
  order, the demo's fixed today and latitude and the per-Source offsets, and
  `buildDemoForecast(name)` builds a scenario's `ServedForecast` through
  `buildForecast`. Both the hosted `/demo` page and the local demo server
  (`demo/demo-server.mjs`, run under Node's TypeScript type stripping) use it,
  so every import reachable from `demo.ts` keeps its `.ts` extension.

All temperatures are in Celsius.

## Sap Collection Log

Daily sap collection is tracked in `data/sap-collection.csv`. Columns:
`date, temp_low_c, temp_high_c, rating, buckets_collected, notes`

- `buckets_collected` is in full-bucket equivalents (e.g. two 3/4 buckets = 1.5)
- `notes` should include actual liters collected when known
- When the user mentions collecting sap, update this file with today's date and the amounts they provide

## Testing

Tests live alongside source (`src/*.test.ts`) and cover the scoring rules,
the weather parsers, `buildForecast` and a characterization of every Demo
Scenario; the Worker handler is not tested. Tests use Vitest with TypeScript.

## Agent skills

### Issue tracker

Issues live in GitHub Issues on `grantlucas/sapcast`, used through `gh`. See `docs/agents/issue-tracker.md`.

### Triage labels

The five default triage labels, each named after its role (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.
