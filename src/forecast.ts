// Sapcast — Forecast
//
// Builds a Forecast from a set of named Sources: Ensemble them, rate every
// Day, find the Best Window, place today in the Season Context, and generate
// the Recommendation adjusted for the season. Every caller (the Worker's
// forecast endpoint and the Demo module) builds its Forecast through
// buildForecast, so the order of those steps lives only here.
//
// Imports carry their .ts extension so Node's type stripping can load this
// module through the Demo module for the local demo server.

import {
  scoreDay,
  findBestWindow,
  generateRecommendation,
  getSeasonContext,
  applySeasonContext,
  type ForecastDay,
  type Recommendation,
  type SeasonInfo,
} from './scoring.ts';
import { ensembleDaily, type DailyTemp } from './weather.ts';

/** One named Source and its daily highs and lows. Names are opaque here. */
export interface Source {
  name: string;
  days: DailyTemp[];
}

/** A date's plain-language weather summary and icon. */
export interface Conditions {
  summary: string;
  icon: string;
}

/** Conditions keyed by date (YYYY-MM-DD). */
export type ConditionsByDate = Record<string, Conditions>;

/** What a user sees as the weather right now. Only some Sources provide it. */
export interface CurrentConditions {
  temperature: number | null;
  summary: string;
  icon: string;
}

export interface SourceTemps {
  tempHigh: number;
  tempLow: number;
}

export interface Forecast {
  /** The first Day, or null when no Source covered any date. */
  today: ForecastDay | null;
  days: ForecastDay[];
  /** Source name -> date -> that Source's temperatures. */
  sources: Record<string, Record<string, SourceTemps>>;
  bestWindow: {
    startDate: string;
    endDate: string;
    length: number;
    avgScore: number;
  } | null;
  recommendation: Recommendation;
  seasonInfo: SeasonInfo;
}

/**
 * A Forecast as the Worker's forecast endpoint serves it, and as the hosted
 * demo embeds it: the Forecast plus the current conditions and whether it came
 * from the cache.
 */
export type ServedForecast = Forecast & { current: CurrentConditions; cached: boolean };

/** The UTC calendar date of `date`, as YYYY-MM-DD. */
export function toIsoDate(date: Date): string {
  return date.toISOString().split('T')[0];
}

const NO_CONDITIONS: Conditions = { summary: '', icon: '' };

/**
 * Builds the Forecast for `lat` from `sources`. A Day whose date has no
 * Conditions gets an empty summary and icon. Today is the first Day's date,
 * or the current UTC date when there are no Days.
 */
export function buildForecast(
  sources: Source[],
  lat: number,
  conditions: ConditionsByDate = {},
): Forecast {
  const days: ForecastDay[] = ensembleDaily(sources.map((s) => s.days)).map(({ date, tempHigh, tempLow }) => {
    const { rating, score } = scoreDay(tempLow, tempHigh);
    const { summary, icon } = conditions[date] ?? NO_CONDITIONS;
    return { date, tempHigh, tempLow, summary, icon, rating, score };
  });

  const bestWindow = findBestWindow(days);
  const today = days[0]?.date ?? toIsoDate(new Date());
  const season = getSeasonContext(lat, today);
  const recommendation = applySeasonContext(generateRecommendation(days, bestWindow), bestWindow, season);

  return {
    today: days[0] ?? null,
    days,
    sources: sourceTemps(sources),
    bestWindow: bestWindow ? {
      startDate: bestWindow.start,
      endDate: bestWindow.end,
      length: bestWindow.days.length,
      avgScore: bestWindow.totalScore / bestWindow.days.length,
    } : null,
    recommendation,
    seasonInfo: season.info,
  };
}

function sourceTemps(sources: Source[]): Forecast['sources'] {
  const bySource: Forecast['sources'] = {};
  for (const { name, days } of sources) {
    const byDate: Record<string, SourceTemps> = {};
    for (const d of days) {
      byDate[d.date] = { tempHigh: d.tempHigh, tempLow: d.tempLow };
    }
    bySource[name] = byDate;
  }
  return bySource;
}
