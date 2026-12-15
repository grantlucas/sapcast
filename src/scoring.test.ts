import { describe, it, expect } from 'vitest';
import {
  scoreDay, findBestWindow, generateRecommendation, formatDate, getSeasonInfo, doyToDate,
  getSeasonContext, applySeasonContext, addDays,
  CLIMATE_SHIFT_DAYS, TAPHOLE_LIFE_DAYS, OPENS_SLACK_DAYS, EARLY_SHOULDER_DAYS, LATE_SHOULDER_DAYS,
  type ForecastDay, type Recommendation, type SeasonContext,
} from './scoring';

// ── Helper to build a day object for findBestWindow / generateRecommendation ──
function day(date: string, tempLow: number, tempHigh: number): ForecastDay {
  const { rating, score } = scoreDay(tempLow, tempHigh);
  return { date, tempLow, tempHigh, summary: '', icon: '', rating, score };
}

// ═══════════════════════════════════════════════════════════════════════════
// scoreDay
// ═══════════════════════════════════════════════════════════════════════════

describe('scoreDay', () => {
  describe('excellent — both low and high in ideal range', () => {
    it('returns excellent for classic ideal conditions (-5°C / 7°C)', () => {
      expect(scoreDay(-5, 7)).toEqual({ rating: 'excellent', score: 3 });
    });

    it('returns excellent at ideal boundary edges (-7°C / 4°C)', () => {
      expect(scoreDay(-7, 4)).toEqual({ rating: 'excellent', score: 3 });
    });

    it('returns excellent at opposite ideal boundary edges (-2°C / 10°C)', () => {
      expect(scoreDay(-2, 10)).toEqual({ rating: 'excellent', score: 3 });
    });
  });

  describe('good — one of low/high in ideal range', () => {
    it('returns good when low is ideal but high is above ideal (-4°C / 14°C)', () => {
      expect(scoreDay(-4, 14)).toEqual({ rating: 'good', score: 2 });
    });

    it('returns good when high is ideal but low is below ideal (-10°C / 6°C)', () => {
      expect(scoreDay(-10, 6)).toEqual({ rating: 'good', score: 2 });
    });

    it('returns good when low is ideal but high is just above threshold (-3°C / 3°C)', () => {
      expect(scoreDay(-3, 3)).toEqual({ rating: 'good', score: 2 });
    });
  });

  describe('fair — freeze-thaw present but neither in ideal range', () => {
    it('returns fair when both outside ideal but freeze-thaw exists (-10°C / 14°C)', () => {
      expect(scoreDay(-10, 14)).toEqual({ rating: 'fair', score: 1 });
    });

    it('returns fair for marginal freeze-thaw (-1°C / 3°C)', () => {
      expect(scoreDay(-1, 3)).toEqual({ rating: 'fair', score: 1 });
    });

    it('returns fair for very cold low with warm high (-15°C / 15°C)', () => {
      expect(scoreDay(-15, 15)).toEqual({ rating: 'fair', score: 1 });
    });
  });

  describe('poor — no freeze-thaw cycle', () => {
    it('returns poor when no freeze (warm night) (3°C / 10°C)', () => {
      expect(scoreDay(3, 10)).toEqual({ rating: 'poor', score: 0 });
    });

    it('returns poor when no thaw (stays frozen) (-10°C / -2°C)', () => {
      expect(scoreDay(-10, -2)).toEqual({ rating: 'poor', score: 0 });
    });

    it('returns poor when exactly at freeze threshold (0°C / 5°C)', () => {
      // tempLow must be < 0 to freeze, so 0 is not freezing
      expect(scoreDay(0, 5)).toEqual({ rating: 'poor', score: 0 });
    });

    it('returns poor when exactly at thaw threshold (-3°C / 2°C)', () => {
      // tempHigh must be > 2 to thaw, so 2 is not thawing
      expect(scoreDay(-3, 2)).toEqual({ rating: 'poor', score: 0 });
    });

    it('returns poor for summer-like conditions (15°C / 25°C)', () => {
      expect(scoreDay(15, 25)).toEqual({ rating: 'poor', score: 0 });
    });

    it('returns poor for deep winter (-25°C / -15°C)', () => {
      expect(scoreDay(-25, -15)).toEqual({ rating: 'poor', score: 0 });
    });
  });

  describe('boundary precision', () => {
    it('low at -7 (inclusive) is in ideal range', () => {
      expect(scoreDay(-7, 7).rating).toBe('excellent');
    });

    it('low at -7.1 is out of ideal range', () => {
      expect(scoreDay(-7.1, 7).rating).toBe('good');
    });

    it('low at -2 (inclusive) is in ideal range', () => {
      expect(scoreDay(-2, 7).rating).toBe('excellent');
    });

    it('low at -1.9 is out of ideal range', () => {
      expect(scoreDay(-1.9, 7).rating).toBe('good');
    });

    it('high at 4 (inclusive) is in ideal range', () => {
      expect(scoreDay(-5, 4).rating).toBe('excellent');
    });

    it('high at 3.9 is out of ideal range', () => {
      expect(scoreDay(-5, 3.9).rating).toBe('good');
    });

    it('high at 10 (inclusive) is in ideal range', () => {
      expect(scoreDay(-5, 10).rating).toBe('excellent');
    });

    it('high at 10.1 is out of ideal range', () => {
      expect(scoreDay(-5, 10.1).rating).toBe('good');
    });
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// findBestWindow
// ═══════════════════════════════════════════════════════════════════════════

describe('findBestWindow', () => {
  it('returns null when all days are poor', () => {
    const days = [
      day('2026-02-17', 3, 10),
      day('2026-02-18', 5, 12),
      day('2026-02-19', 2, 8),
    ];
    expect(findBestWindow(days)).toBeNull();
  });

  it('returns null when all days are fair (score 1)', () => {
    const days = [
      day('2026-02-17', -10, 14),
      day('2026-02-18', -1, 3),
    ];
    expect(findBestWindow(days)).toBeNull();
  });

  it('returns a single-day window', () => {
    const days = [
      day('2026-02-17', 3, 10),   // poor
      day('2026-02-18', -5, 7),    // excellent
      day('2026-02-19', 5, 12),    // poor
    ];
    const result = findBestWindow(days);
    expect(result).not.toBeNull();
    expect(result!.start).toBe('2026-02-18');
    expect(result!.end).toBe('2026-02-18');
    expect(result!.days).toHaveLength(1);
  });

  it('returns multi-day consecutive window', () => {
    const days = [
      day('2026-02-17', -5, 7),    // excellent
      day('2026-02-18', -4, 6),    // excellent
      day('2026-02-19', -3, 5),    // excellent
      day('2026-02-20', 3, 10),    // poor
    ];
    const result = findBestWindow(days);
    expect(result!.start).toBe('2026-02-17');
    expect(result!.end).toBe('2026-02-19');
    expect(result!.days).toHaveLength(3);
  });

  it('picks the longer window when there are two runs', () => {
    const days = [
      day('2026-02-17', -5, 7),    // excellent
      day('2026-02-18', 3, 10),    // poor (breaks run)
      day('2026-02-19', -4, 6),    // excellent
      day('2026-02-20', -3, 5),    // excellent
      day('2026-02-21', -6, 8),    // excellent
    ];
    const result = findBestWindow(days);
    expect(result!.start).toBe('2026-02-19');
    expect(result!.days).toHaveLength(3);
  });

  it('picks higher total score when runs are equal length', () => {
    const days = [
      day('2026-02-17', -10, 6),   // good (score 2)
      day('2026-02-18', -10, 6),   // good (score 2)
      day('2026-02-19', 3, 10),    // poor (breaks run)
      day('2026-02-20', -5, 7),    // excellent (score 3)
      day('2026-02-21', -4, 6),    // excellent (score 3)
    ];
    const result = findBestWindow(days);
    // Both runs are length 2, but second has score 6 vs 4
    expect(result!.start).toBe('2026-02-20');
    expect(result!.totalScore).toBe(6);
  });

  it('handles trailing run (no poor day at end)', () => {
    const days = [
      day('2026-02-17', 3, 10),    // poor
      day('2026-02-18', -5, 7),    // excellent
      day('2026-02-19', -4, 6),    // excellent
    ];
    const result = findBestWindow(days);
    expect(result!.start).toBe('2026-02-18');
    expect(result!.end).toBe('2026-02-19');
    expect(result!.days).toHaveLength(2);
  });

  it('handles empty days array', () => {
    expect(findBestWindow([])).toBeNull();
  });

  it('includes good days (score 2) in windows', () => {
    const days = [
      day('2026-02-17', -4, 14),   // good (score 2 — low ideal, high not)
      day('2026-02-18', -5, 7),    // excellent (score 3)
    ];
    const result = findBestWindow(days);
    expect(result!.days).toHaveLength(2);
    expect(result!.totalScore).toBe(5);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// generateRecommendation
// ═══════════════════════════════════════════════════════════════════════════

describe('generateRecommendation', () => {
  describe('tap_now — best window starts today', () => {
    it('recommends tapping now for excellent multi-day window starting today', () => {
      const days = [
        day('2026-02-17', -5, 7),
        day('2026-02-18', -4, 6),
        day('2026-02-19', -3, 5),
        day('2026-02-20', 3, 10),
      ];
      const bestWindow = findBestWindow(days);
      const rec = generateRecommendation(days, bestWindow);
      expect(rec.type).toBe('tap_now');
      expect(rec.message).toContain('Tap now');
      expect(rec.message).toContain('excellent');
      expect(rec.message).toContain('3 days');
    });

    it('says "good" quality when avg score < 2.5', () => {
      const days = [
        day('2026-02-17', -10, 6),  // good (2)
        day('2026-02-18', -10, 6),  // good (2)
        day('2026-02-19', 3, 10),   // poor
      ];
      const bestWindow = findBestWindow(days);
      const rec = generateRecommendation(days, bestWindow);
      expect(rec.type).toBe('tap_now');
      expect(rec.message).toContain('good');
    });

    it('mentions great stretch for 3+ day window starting today', () => {
      const days = [
        day('2026-02-17', -5, 7),
        day('2026-02-18', -4, 6),
        day('2026-02-19', -3, 5),
        day('2026-02-20', 3, 10),
      ];
      const bestWindow = findBestWindow(days);
      const rec = generateRecommendation(days, bestWindow);
      expect(rec.type).toBe('tap_now');
      expect(rec.message).toContain('Great stretch');
    });

    it('does not mention great stretch for 2-day window', () => {
      const days = [
        day('2026-02-17', -10, 6),  // good (2)
        day('2026-02-18', -10, 6),  // good (2)
        day('2026-02-19', 3, 10),   // poor
      ];
      const bestWindow = findBestWindow(days);
      const rec = generateRecommendation(days, bestWindow);
      expect(rec.type).toBe('tap_now');
      expect(rec.message).not.toContain('Great stretch');
    });
  });

  describe('1-day window — too brief to recommend tapping', () => {
    it('returns no_window for a single good day starting today', () => {
      const days = [
        day('2026-02-17', -5, 7),   // excellent
        day('2026-02-18', 3, 10),   // poor
      ];
      const bestWindow = findBestWindow(days);
      const rec = generateRecommendation(days, bestWindow);
      expect(rec.type).toBe('no_window');
      expect(rec.message).toContain('1-day window');
      expect(rec.message).toContain('today');
    });

    it('returns no_window for a single good day in the future', () => {
      const days = [
        day('2026-02-17', 3, 10),   // poor
        day('2026-02-18', -5, 7),   // excellent
        day('2026-02-19', 3, 10),   // poor
      ];
      const bestWindow = findBestWindow(days);
      const rec = generateRecommendation(days, bestWindow);
      expect(rec.type).toBe('no_window');
      expect(rec.message).toContain('1-day window');
      expect(rec.message).toContain('coming');
    });
  });

  describe('upcoming — best window starts in the future', () => {
    it('says "Good window" for a 2-day upcoming window', () => {
      const days = [
        day('2026-02-17', 3, 10),    // poor
        day('2026-02-18', -5, 7),     // excellent
        day('2026-02-19', -4, 6),     // excellent
        day('2026-02-20', 3, 10),     // poor
      ];
      const bestWindow = findBestWindow(days);
      const rec = generateRecommendation(days, bestWindow);
      expect(rec.type).toBe('upcoming');
      expect(rec.message).toContain('Good window coming');
      expect(rec.message).toContain('2 days');
    });

    it('says "Great window" for a 3+ day upcoming window', () => {
      const days = [
        day('2026-02-17', 3, 10),    // poor
        day('2026-02-18', -5, 7),     // excellent
        day('2026-02-19', -4, 6),     // excellent
        day('2026-02-20', -3, 5),     // excellent
        day('2026-02-21', 3, 10),     // poor
      ];
      const bestWindow = findBestWindow(days);
      const rec = generateRecommendation(days, bestWindow);
      expect(rec.type).toBe('upcoming');
      expect(rec.message).toContain('Great window coming');
      expect(rec.message).toContain('3 days');
    });
  });

  describe('season_over — all nights above freezing', () => {
    it('detects season may be over', () => {
      const days = [
        day('2026-02-17', 5, 15),
        day('2026-02-18', 3, 12),
        day('2026-02-19', 8, 20),
      ];
      const rec = generateRecommendation(days, null);
      expect(rec.type).toBe('season_over');
      expect(rec.message).toContain('Season may be over');
    });
  });

  describe('too_cold — all days stay frozen', () => {
    it('detects too cold conditions', () => {
      const days = [
        day('2026-02-17', -20, -5),
        day('2026-02-18', -18, -3),
        day('2026-02-19', -15, 0),
      ];
      const rec = generateRecommendation(days, null);
      expect(rec.type).toBe('too_cold');
      expect(rec.message).toContain('Too cold');
    });
  });

  describe('no_window — mixed but no good consecutive days', () => {
    it('returns no_window for mixed conditions with no good run', () => {
      const days = [
        day('2026-02-17', -10, 14),  // fair
        day('2026-02-18', 3, 10),    // poor
        day('2026-02-19', -1, 3),    // fair
      ];
      const rec = generateRecommendation(days, null);
      expect(rec.type).toBe('no_window');
    });
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// formatDate
// ═══════════════════════════════════════════════════════════════════════════

describe('formatDate', () => {
  it('formats a date string in en-US short format', () => {
    const result = formatDate('2026-02-17');
    // Should contain day of week, month, and day number
    expect(result).toMatch(/Tue/);
    expect(result).toMatch(/Feb/);
    expect(result).toMatch(/17/);
  });

  it('handles different dates correctly', () => {
    const result = formatDate('2026-03-01');
    expect(result).toMatch(/Sun/);
    expect(result).toMatch(/Mar/);
    expect(result).toMatch(/1/);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// doyToDate
// ═══════════════════════════════════════════════════════════════════════════

describe('doyToDate', () => {
  it('DOY 1 = Jan 1', () => {
    expect(doyToDate(1, 2026)).toBe('2026-01-01');
  });

  it('DOY 59 = Feb 28 in a non-leap year', () => {
    expect(doyToDate(59, 2026)).toBe('2026-02-28');
  });

  it('DOY 60 = Feb 29 in a leap year', () => {
    expect(doyToDate(60, 2028)).toBe('2028-02-29');
  });

  it('DOY 60 = Mar 1 in a non-leap year', () => {
    expect(doyToDate(60, 2026)).toBe('2026-03-01');
  });

  it('DOY 365 = Dec 31 in a non-leap year', () => {
    expect(doyToDate(365, 2026)).toBe('2026-12-31');
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// getSeasonInfo
// ═══════════════════════════════════════════════════════════════════════════

describe('getSeasonInfo', () => {
  const S = CLIMATE_SHIFT_DAYS;

  describe('exact reference point matches', () => {
    it('lat 39 — Southern OH/PA', () => {
      const info = getSeasonInfo(39, 2026);
      expect(info.tapByDate).toBe(doyToDate(45 - S, 2026));
      expect(info.seasonEndDate).toBe(doyToDate(59 - S, 2026));
    });

    it('lat 45 — Vermont/NH', () => {
      const info = getSeasonInfo(45, 2026);
      expect(info.tapByDate).toBe(doyToDate(76 - S, 2026));
      expect(info.seasonEndDate).toBe(doyToDate(90 - S, 2026));
    });

    it('lat 49 — Far northern Ontario', () => {
      const info = getSeasonInfo(49, 2026);
      expect(info.tapByDate).toBe(doyToDate(104 - S, 2026));
      expect(info.seasonEndDate).toBe(doyToDate(118 - S, 2026));
    });
  });

  describe('interpolation between reference points', () => {
    it('lat 41 — halfway between 39 and 43', () => {
      const info = getSeasonInfo(41, 2026);
      // tapByDoy: 45 + 0.5 * (65-45) = 55
      expect(info.tapByDate).toBe(doyToDate(55 - S, 2026));
      // seasonEndDoy: 59 + 0.5 * (79-59) = 69
      expect(info.seasonEndDate).toBe(doyToDate(69 - S, 2026));
    });

    it('lat 44 — quarter between 43 and 45', () => {
      const info = getSeasonInfo(44, 2026);
      // tapByDoy: 65 + 0.5 * (76-65) = 65 + 5.5 = 71 (rounded)
      expect(info.tapByDate).toBe(doyToDate(71 - S, 2026));
      // seasonEndDoy: 79 + 0.5 * (90-79) = 79 + 5.5 = 85 (rounded)
      expect(info.seasonEndDate).toBe(doyToDate(85 - S, 2026));
    });
  });

  describe('clamping', () => {
    it('clamps latitude below 39 to 39', () => {
      const info = getSeasonInfo(35, 2026);
      const ref = getSeasonInfo(39, 2026);
      expect(info.tapByDate).toBe(ref.tapByDate);
      expect(info.seasonEndDate).toBe(ref.seasonEndDate);
    });

    it('clamps latitude above 49 to 49', () => {
      const info = getSeasonInfo(55, 2026);
      const ref = getSeasonInfo(49, 2026);
      expect(info.tapByDate).toBe(ref.tapByDate);
      expect(info.seasonEndDate).toBe(ref.seasonEndDate);
    });
  });

  describe('abs-latitude for southern hemisphere', () => {
    it('negative latitude uses absolute value', () => {
      const info = getSeasonInfo(-45, 2026);
      const ref = getSeasonInfo(45, 2026);
      expect(info.tapByDate).toBe(ref.tapByDate);
      expect(info.seasonEndDate).toBe(ref.seasonEndDate);
    });
  });

  describe('message content', () => {
    it('contains key phrases', () => {
      const info = getSeasonInfo(45, 2026);
      expect(info.message).toContain('Based on your latitude');
      expect(info.message).toContain('opens around');
      expect(info.message).toContain('wraps up around');
      expect(info.message).toContain('tap your trees anyway');
      expect(info.message).toContain('about 4 weeks');
    });
  });

  describe('leap year handling', () => {
    it('produces valid dates for leap year 2028', () => {
      const info = getSeasonInfo(45, 2028);
      // Same DOY lands one calendar day earlier than in a non-leap year
      expect(info.tapByDate).toBe(doyToDate(76 - S, 2028));
      expect(info.seasonEndDate).toBe(doyToDate(90 - S, 2028));
      // Both should be valid date strings
      expect(new Date(info.tapByDate + 'T12:00:00').getFullYear()).toBe(2028);
      expect(new Date(info.seasonEndDate + 'T12:00:00').getFullYear()).toBe(2028);
    });
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Season bounds
// ═══════════════════════════════════════════════════════════════════════════

describe('getSeasonInfo — season bounds', () => {
  it('opens a taphole-life plus slack before season end', () => {
    const info = getSeasonInfo(45, 2026);
    expect(info.opensDate).toBe(addDays(info.seasonEndDate, -(TAPHOLE_LIFE_DAYS + OPENS_SLACK_DAYS)));
  });

  it('puts the shoulders outside the expected season', () => {
    const info = getSeasonInfo(45, 2026);
    expect(info.earlyShoulderStart).toBe(addDays(info.opensDate, -EARLY_SHOULDER_DAYS));
    expect(info.lateShoulderEnd).toBe(addDays(info.seasonEndDate, LATE_SHOULDER_DAYS));
  });

  it('orders the dates opens < tap by < season end at every latitude', () => {
    for (const lat of [39, 41, 43, 45, 47, 49]) {
      const info = getSeasonInfo(lat, 2026);
      expect(info.opensDate < info.tapByDate).toBe(true);
      expect(info.tapByDate < info.seasonEndDate).toBe(true);
    }
  });

  it('opens later further north', () => {
    expect(getSeasonInfo(39, 2026).opensDate < getSeasonInfo(45, 2026).opensDate).toBe(true);
    expect(getSeasonInfo(45, 2026).opensDate < getSeasonInfo(49, 2026).opensDate).toBe(true);
  });
});

describe('addDays', () => {
  it('crosses month and year boundaries', () => {
    expect(addDays('2026-02-27', 2)).toBe('2026-03-01');
    expect(addDays('2027-01-05', -10)).toBe('2026-12-26');
  });
});

describe('getSeasonContext', () => {
  const LAT = 45;
  const info2026 = getSeasonInfo(LAT, 2026);

  it('mid-December is off_pre and shows next year\'s season', () => {
    const ctx = getSeasonContext(LAT, '2026-12-15');
    expect(ctx.phase).toBe('off_pre');
    expect(ctx.info.opensDate.startsWith('2027-')).toBe(true);
  });

  it('early January is off_pre for the same year', () => {
    const ctx = getSeasonContext(LAT, '2026-01-05');
    expect(ctx.phase).toBe('off_pre');
    expect(ctx.info.opensDate).toBe(info2026.opensDate);
  });

  it('phase boundaries', () => {
    expect(getSeasonContext(LAT, addDays(info2026.earlyShoulderStart, -1)).phase).toBe('off_pre');
    expect(getSeasonContext(LAT, info2026.earlyShoulderStart).phase).toBe('early_shoulder');
    expect(getSeasonContext(LAT, addDays(info2026.opensDate, -1)).phase).toBe('early_shoulder');
    expect(getSeasonContext(LAT, info2026.opensDate).phase).toBe('in_season');
    expect(getSeasonContext(LAT, info2026.seasonEndDate).phase).toBe('in_season');
    expect(getSeasonContext(LAT, addDays(info2026.seasonEndDate, 1)).phase).toBe('late_shoulder');
    expect(getSeasonContext(LAT, info2026.lateShoulderEnd).phase).toBe('late_shoulder');
    expect(getSeasonContext(LAT, addDays(info2026.lateShoulderEnd, 1)).phase).toBe('off_post');
  });

  it('summer is off_post with next season\'s dates; fall is off_pre', () => {
    const summer = getSeasonContext(LAT, '2026-06-15');
    expect(summer.phase).toBe('off_post');
    expect(summer.info.opensDate.startsWith('2027-')).toBe(true);
    expect(getSeasonContext(LAT, '2026-09-15').phase).toBe('off_pre');
  });

  it('an early shoulder that starts in late December is caught across the year boundary', () => {
    // At 39° the early shoulder for next year's season begins in late December
    const next = getSeasonInfo(39, 2027);
    expect(next.earlyShoulderStart.startsWith('2026-12-')).toBe(true);
    const ctx = getSeasonContext(39, next.earlyShoulderStart);
    expect(ctx.phase).toBe('early_shoulder');
    expect(ctx.info.opensDate).toBe(next.opensDate);
  });
});

describe('applySeasonContext', () => {
  const info = getSeasonInfo(45, 2026);
  const ctx = (phase: SeasonContext['phase']): SeasonContext => ({ phase, info });

  // Builds a forecast + window + base recommendation from [low, high] pairs
  function scenario(temps: [number, number][]) {
    const days = temps.map(([lo, hi], i) => day(addDays('2026-03-01', i), lo, hi));
    const win = findBestWindow(days);
    return { win, rec: generateRecommendation(days, win) };
  }

  const strongRun = scenario([[-5, 6], [-4, 7], [-6, 5], [-3, 8], [5, 12], [6, 14], [5, 13]]);
  const twoDay = scenario([[-5, 6], [-4, 7], [5, 12], [6, 14], [5, 13], [6, 12], [7, 15]]);
  const allWarm = scenario([[3, 14], [4, 16], [5, 15], [6, 18], [4, 13], [5, 16], [7, 19]]);
  const frozen = scenario([[-18, -6], [-20, -8], [-15, -3], [-12, 0], [-14, -2], [-16, -5], [-11, 1]]);

  it('in season passes the forecast recommendation through', () => {
    expect(applySeasonContext(strongRun.rec, strongRun.win, ctx('in_season'))).toEqual(strongRun.rec);
  });

  it('off_pre blocks even a strong run', () => {
    const rec = applySeasonContext(strongRun.rec, strongRun.win, ctx('off_pre'));
    expect(rec.type).toBe('off_season');
    expect(rec.message).toContain('Too early');
    expect(rec.message).toContain(formatDate(info.opensDate));
  });

  it('off_post is season over regardless of forecast', () => {
    const rec = applySeasonContext(strongRun.rec, strongRun.win, ctx('off_post'));
    expect(rec.type).toBe('season_over');
  });

  it('early shoulder: a sustained run overrides the calendar', () => {
    const rec = applySeasonContext(strongRun.rec, strongRun.win, ctx('early_shoulder'));
    expect(rec.type).toBe('tap_now');
    expect(rec.message).toContain('starting early');
    expect(rec.message).toContain('4 weeks');
  });

  it('early shoulder: a short run does not', () => {
    expect(twoDay.rec.type).toBe('tap_now');
    const rec = applySeasonContext(twoDay.rec, twoDay.win, ctx('early_shoulder'));
    expect(rec.type).toBe('off_season');
    expect(rec.message).toContain('Not yet');
  });

  it('late shoulder: active freeze-thaw keeps the season going', () => {
    const rec = applySeasonContext(twoDay.rec, twoDay.win, ctx('late_shoulder'));
    expect(rec.type).toBe('tap_now');
    expect(rec.message).toContain('running late');
  });

  it('late shoulder: no runs means pull your taps', () => {
    const rec = applySeasonContext(allWarm.rec, allWarm.win, ctx('late_shoulder'));
    expect(rec.type).toBe('season_over');
    expect(rec.message).toContain('pull your taps');
  });

  it('late shoulder: a cold snap stays too_cold', () => {
    const rec: Recommendation = applySeasonContext(frozen.rec, frozen.win, ctx('late_shoulder'));
    expect(rec.type).toBe('too_cold');
  });
});
