// Sapcast — Demo Scenarios
//
// Canned data for the hosted /demo page. Sapcast is only useful during the
// few-week tapping season — outside it there's no freeze-thaw to show a
// first-time visitor, so the live forecast can't make the case for itself.
// These scenarios push fabricated but plausible temperatures through the
// real scoring/ensemble code (scoreDay, findBestWindow,
// generateRecommendation, getSeasonInfo, ensembleDaily), so every rating,
// recommendation and date the demo shows is what the production code
// actually computes — only the temperatures are made up. The same scenarios
// generate the screenshots in DEMO.md through demo/demo-server.mjs.
//
// Imports carry their .ts extension so Node's type stripping can load this
// module directly, as the local demo server does with the scoring and
// weather modules.

import {
  scoreDay,
  findBestWindow,
  generateRecommendation,
  getSeasonContext,
  applySeasonContext,
  type ForecastDay,
} from './scoring.ts';
import { ensembleDaily } from './weather.ts';

export const DEMO_TODAY = '2026-03-10';
export const DEMO_LAT = 45.35; // Ottawa valley — a mid-range sugarbush latitude

const DEMO_SOURCE_NAMES = ['Pirate Weather (US)', 'ECMWF (EU)', 'GEM (Canada)', 'GFS (US)'];

// Per-model spread around each scenario's [low, high]. Offsets sum to zero so
// the ensemble average lands exactly on the intended temperature.
const DEMO_LOW_OFFSETS = [-0.9, 0.4, 1.1, -0.6];
const DEMO_HIGH_OFFSETS = [0.7, -1.2, 0.8, -0.3];

export interface DemoScenario {
  label: string;
  current: { temperature: number; summary: string; icon: string };
  today?: string; // defaults to DEMO_TODAY — set to show other season phases
  temps: [number, number][]; // [low, high] per day, °C
  summaries: string[];
}

export const DEMO_SCENARIOS: Record<string, DemoScenario> = {
  'tap-now': {
    label: 'Five-day excellent run starting today',
    current: { temperature: 4.2, summary: 'Partly Cloudy', icon: 'partly-cloudy-day' },
    temps: [[-5, 6], [-4, 7], [-6, 5], [-3, 9], [-2, 11], [1, 12], [-1, 8]],
    summaries: [
      'Partly cloudy throughout the day.',
      'Clear throughout the day.',
      'Light snow overnight.',
      'Sunny and mild.',
      'Mostly cloudy throughout the day.',
      'Rain in the afternoon.',
      'Clear throughout the day.',
    ],
  },
  upcoming: {
    label: 'Warm now, strong window opening Friday',
    current: { temperature: 7.8, summary: 'Mostly Cloudy', icon: 'cloudy' },
    temps: [[2, 8], [1, 6], [-1, 1], [-4, 5], [-6, 6], [-3, 8], [-8, 3]],
    summaries: [
      'Mostly cloudy throughout the day.',
      'Drizzle in the morning.',
      'Snow showers throughout the day.',
      'Clear throughout the day.',
      'Sunny and cold.',
      'Partly cloudy throughout the day.',
      'Cold with clear skies.',
    ],
  },
  marginal: {
    label: 'Only a brief one-day window — no real run',
    current: { temperature: -1.4, summary: 'Flurries', icon: 'snow' },
    temps: [[-9, 3], [-1, 3], [-4, 6], [-1, 2], [1, 5], [-10, 1], [-8, 3]],
    summaries: [
      'Flurries in the morning.',
      'Overcast throughout the day.',
      'Sunny and mild.',
      'Light snow in the evening.',
      'Rain throughout the day.',
      'Clear and very cold.',
      'Partly cloudy throughout the day.',
    ],
  },
  'too-cold': {
    label: 'Deep freeze — nothing thaws',
    current: { temperature: -16.3, summary: 'Clear', icon: 'clear-day' },
    temps: [[-18, -6], [-20, -8], [-15, -3], [-12, 0], [-14, -2], [-16, -5], [-11, 1]],
    summaries: [
      'Clear and frigid.',
      'Clear throughout the day.',
      'Partly cloudy throughout the day.',
      'Light snow in the afternoon.',
      'Mostly cloudy throughout the day.',
      'Clear and very cold.',
      'Flurries in the morning.',
    ],
  },
  'off-season': {
    label: 'December freeze-thaw — too early to tap',
    today: '2025-12-15',
    current: { temperature: 3.1, summary: 'Overcast', icon: 'cloudy' },
    temps: [[-5, 5], [-4, 6], [-6, 4], [-3, 7], [-2, 3], [-8, -1], [-10, -3]],
    summaries: [
      'Overcast throughout the day.',
      'Partly cloudy throughout the day.',
      'Light snow overnight.',
      'Mild with some sun.',
      'Drizzle in the afternoon.',
      'Turning colder.',
      'Clear and cold.',
    ],
  },
  'early-start': {
    label: 'Sustained run two weeks before the usual opening',
    today: '2026-02-06',
    current: { temperature: 2.4, summary: 'Partly Cloudy', icon: 'partly-cloudy-day' },
    temps: [[-6, 5], [-5, 6], [-4, 7], [-3, 6], [-7, 3], [-9, 1], [-12, -2]],
    summaries: [
      'Partly cloudy throughout the day.',
      'Sunny and mild.',
      'Clear throughout the day.',
      'Mostly cloudy throughout the day.',
      'Light snow in the evening.',
      'Turning colder.',
      'Clear and frigid.',
    ],
  },
  'season-over': {
    label: 'Season done — no freezing nights left',
    current: { temperature: 13.1, summary: 'Sunny', icon: 'clear-day' },
    temps: [[3, 14], [4, 16], [5, 15], [6, 18], [4, 13], [5, 16], [7, 19]],
    summaries: [
      'Sunny throughout the day.',
      'Warm and clear.',
      'Partly cloudy throughout the day.',
      'Sunny and warm.',
      'Rain in the morning.',
      'Mostly sunny throughout the day.',
      'Warm with clear skies.',
    ],
  },
};

export const DEMO_SCENARIO_ORDER = ['tap-now', 'upcoming', 'marginal', 'too-cold', 'off-season', 'early-start', 'season-over'];

function demoDates(n: number, today: string): string[] {
  const out: string[] = [];
  const start = new Date(today + 'T12:00:00Z');
  for (let i = 0; i < n; i++) {
    const d = new Date(start);
    d.setUTCDate(d.getUTCDate() + i);
    out.push(d.toISOString().split('T')[0]);
  }
  return out;
}

// Builds the response the hosted demo embeds for a scenario. An unknown name
// falls back to the tap-now scenario.
export function buildDemoForecast(name: string) {
  const sc = DEMO_SCENARIOS[name] ?? DEMO_SCENARIOS['tap-now'];
  const dates = demoDates(sc.temps.length, sc.today ?? DEMO_TODAY);

  const namedSources = DEMO_SOURCE_NAMES.map((sourceName, si) => ({
    name: sourceName,
    days: dates.map((date, di) => ({
      date,
      tempLow: sc.temps[di][0] + DEMO_LOW_OFFSETS[si],
      tempHigh: sc.temps[di][1] + DEMO_HIGH_OFFSETS[si],
    })),
  }));

  const ensembled = ensembleDaily(namedSources.map((s) => s.days));

  const sourcesMap: Record<string, Record<string, { tempHigh: number; tempLow: number }>> = {};
  for (const { name: sourceName, days: sDays } of namedSources) {
    const byDate: Record<string, { tempHigh: number; tempLow: number }> = {};
    for (const d of sDays) {
      byDate[d.date] = { tempHigh: d.tempHigh, tempLow: d.tempLow };
    }
    sourcesMap[sourceName] = byDate;
  }

  const days: ForecastDay[] = ensembled.map(({ date, tempHigh, tempLow }, i) => {
    const { rating, score } = scoreDay(tempLow, tempHigh);
    return { date, tempHigh, tempLow, summary: sc.summaries[i] ?? '', icon: '', rating, score };
  });

  const bestWindow = findBestWindow(days);
  const season = getSeasonContext(DEMO_LAT, dates[0]);
  const recommendation = applySeasonContext(generateRecommendation(days, bestWindow), bestWindow, season);
  const seasonInfo = season.info;

  return {
    current: sc.current,
    today: days[0] ?? null,
    days,
    sources: sourcesMap,
    bestWindow: bestWindow ? {
      startDate: bestWindow.start,
      endDate: bestWindow.end,
      length: bestWindow.days.length,
      avgScore: bestWindow.totalScore / bestWindow.days.length,
    } : null,
    recommendation,
    seasonInfo,
    cached: false,
  };
}
