import { describe, it, expect } from 'vitest';
import { buildDemoForecast, DEMO_LAT, DEMO_SCENARIO_ORDER } from './demo';
import { getSeasonContext, type RecommendationType, type SeasonPhase } from './scoring';

// Characterization of every Demo Scenario: the values the pipeline produced
// before the Demo module was extracted. A change to the scoring or season
// rules shows up here as a named scenario changing.
const scenarios: {
  name: string;
  recommendation: RecommendationType;
  bestWindow: { startDate: string; endDate: string; length: number } | null;
  phase: SeasonPhase;
}[] = [
  { name: 'tap-now', recommendation: 'tap_now', bestWindow: { startDate: '2026-03-10', endDate: '2026-03-14', length: 5 }, phase: 'in_season' },
  { name: 'upcoming', recommendation: 'upcoming', bestWindow: { startDate: '2026-03-13', endDate: '2026-03-15', length: 3 }, phase: 'in_season' },
  { name: 'marginal', recommendation: 'no_window', bestWindow: { startDate: '2026-03-12', endDate: '2026-03-12', length: 1 }, phase: 'in_season' },
  { name: 'too-cold', recommendation: 'too_cold', bestWindow: null, phase: 'in_season' },
  { name: 'off-season', recommendation: 'off_season', bestWindow: { startDate: '2025-12-15', endDate: '2025-12-19', length: 5 }, phase: 'off_pre' },
  { name: 'early-start', recommendation: 'tap_now', bestWindow: { startDate: '2026-02-06', endDate: '2026-02-10', length: 5 }, phase: 'early_shoulder' },
  { name: 'season-over', recommendation: 'season_over', bestWindow: null, phase: 'in_season' },
];

describe('buildDemoForecast', () => {
  it('has one characterization row per Demo Scenario, in scenario order', () => {
    expect(scenarios.map((s) => s.name)).toEqual(DEMO_SCENARIO_ORDER);
  });

  it.each(scenarios)('$name: $recommendation in $phase', ({ name, recommendation, bestWindow, phase }) => {
    const forecast = buildDemoForecast(name);

    expect(forecast.recommendation.type).toBe(recommendation);
    expect(forecast.bestWindow && {
      startDate: forecast.bestWindow.startDate,
      endDate: forecast.bestWindow.endDate,
      length: forecast.bestWindow.length,
    }).toEqual(bestWindow);
    // The Forecast carries Season Info but not the Season Phase, so read the
    // phase for the scenario's today at the demo's latitude.
    expect(forecast.today).not.toBeNull();
    expect(getSeasonContext(DEMO_LAT, forecast.today!.date).phase).toBe(phase);
  });

  it('falls back to the tap-now scenario for an unknown name', () => {
    expect(buildDemoForecast('no-such-scenario')).toEqual(buildDemoForecast('tap-now'));
  });
});
