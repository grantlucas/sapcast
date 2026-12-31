import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { buildForecast, toIsoDate, type ConditionsByDate, type Forecast, type Source } from './forecast';

// Ottawa valley; every date below falls inside its 2026 season, so the
// Season Context leaves the forecast's Recommendation as it is.
const LAT = 45.35;

const cases: {
  label: string;
  sources: Source[];
  conditions?: ConditionsByDate;
  expected: Partial<Forecast>;
}[] = [
  {
    label: 'a single Source rates its own temperatures',
    sources: [
      { name: 'ECMWF (EU)', days: [
        { date: '2026-03-10', tempLow: -5, tempHigh: 7 },
        { date: '2026-03-11', tempLow: 2, tempHigh: 9 },
      ] },
    ],
    expected: {
      days: [
        { date: '2026-03-10', tempLow: -5, tempHigh: 7, summary: '', icon: '', rating: 'excellent', score: 3 },
        { date: '2026-03-11', tempLow: 2, tempHigh: 9, summary: '', icon: '', rating: 'poor', score: 0 },
      ],
      today: { date: '2026-03-10', tempLow: -5, tempHigh: 7, summary: '', icon: '', rating: 'excellent', score: 3 },
      sources: {
        'ECMWF (EU)': {
          '2026-03-10': { tempHigh: 7, tempLow: -5 },
          '2026-03-11': { tempHigh: 9, tempLow: 2 },
        },
      },
    },
  },
  {
    label: 'Sources covering different dates count each date from the Sources that cover it',
    sources: [
      { name: 'A', days: [
        { date: '2026-03-10', tempLow: -4, tempHigh: 6 },
        { date: '2026-03-11', tempLow: -6, tempHigh: 8 },
      ] },
      { name: 'B', days: [
        { date: '2026-03-11', tempLow: -2, tempHigh: 4 },
        { date: '2026-03-12', tempLow: -3, tempHigh: 5 },
      ] },
    ],
    expected: {
      days: [
        { date: '2026-03-10', tempLow: -4, tempHigh: 6, summary: '', icon: '', rating: 'excellent', score: 3 },
        { date: '2026-03-11', tempLow: -4, tempHigh: 6, summary: '', icon: '', rating: 'excellent', score: 3 },
        { date: '2026-03-12', tempLow: -3, tempHigh: 5, summary: '', icon: '', rating: 'excellent', score: 3 },
      ],
      sources: {
        A: {
          '2026-03-10': { tempHigh: 6, tempLow: -4 },
          '2026-03-11': { tempHigh: 8, tempLow: -6 },
        },
        B: {
          '2026-03-11': { tempHigh: 4, tempLow: -2 },
          '2026-03-12': { tempHigh: 5, tempLow: -3 },
        },
      },
    },
  },
  {
    label: 'Conditions are matched to Days by date, and a date without any falls back to empty',
    sources: [
      { name: 'A', days: [
        { date: '2026-03-10', tempLow: -5, tempHigh: 7 },
        { date: '2026-03-11', tempLow: -5, tempHigh: 7 },
      ] },
    ],
    conditions: {
      '2026-03-11': { summary: 'Light snow overnight.', icon: 'snow' },
      '2026-03-20': { summary: 'Not a forecast date.', icon: 'rain' },
    },
    expected: {
      days: [
        { date: '2026-03-10', tempLow: -5, tempHigh: 7, summary: '', icon: '', rating: 'excellent', score: 3 },
        { date: '2026-03-11', tempLow: -5, tempHigh: 7, summary: 'Light snow overnight.', icon: 'snow', rating: 'excellent', score: 3 },
      ],
    },
  },
  {
    label: 'the Best Window is reshaped into start date, end date, length and average score',
    sources: [
      { name: 'A', days: [
        { date: '2026-03-10', tempLow: -5, tempHigh: 7 }, // excellent, 3
        { date: '2026-03-11', tempLow: -5, tempHigh: 12 }, // good, 2
        { date: '2026-03-12', tempLow: 1, tempHigh: 5 }, // poor, 0
      ] },
    ],
    expected: {
      bestWindow: { startDate: '2026-03-10', endDate: '2026-03-11', length: 2, avgScore: 2.5 },
      recommendation: { type: 'tap_now', message: 'Tap now — excellent conditions for the next 2 days.' },
    },
  },
  {
    label: 'no Sources still gives a Forecast, placed in the season by the current date',
    sources: [],
    expected: {
      today: null,
      days: [],
      sources: {},
      bestWindow: null,
      recommendation: { type: 'season_over', message: 'Season may be over — no freezing nights in the forecast.' },
      seasonInfo: expect.objectContaining({
        opensDate: '2026-02-20',
        tapByDate: '2026-03-13',
        seasonEndDate: '2026-03-27',
      }),
    },
  },
];

describe('buildForecast', () => {
  // Pins the current date for the row with no Sources, whose today falls back to it.
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date('2026-03-10T12:00:00Z'), toFake: ['Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(cases)('$label', ({ sources, conditions, expected }) => {
    const forecast = buildForecast(sources, LAT, conditions);
    // Compare only the fields the row names, each one exactly.
    const named = Object.fromEntries(Object.keys(expected).map((k) => [k, forecast[k as keyof Forecast]]));
    expect(named).toEqual(expected);
  });
});

describe('toIsoDate', () => {
  it.each([
    { label: 'midday UTC', date: new Date('2026-03-10T12:00:00Z'), expected: '2026-03-10' },
    { label: 'the last minute of a UTC day', date: new Date('2026-03-10T23:59:00Z'), expected: '2026-03-10' },
    { label: 'an evening west of UTC that is already the next UTC day', date: new Date('2026-03-10T21:00:00-05:00'), expected: '2026-03-11' },
  ])('$label', ({ date, expected }) => {
    expect(toIsoDate(date)).toBe(expected);
  });
});
