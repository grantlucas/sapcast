// ── Types ──────────────────────────────────────────────────────────────────

export type Rating = 'excellent' | 'good' | 'fair' | 'poor' | 'unknown';

export interface DayScore {
  rating: Rating;
  score: number;
}

export interface ForecastDay {
  date: string;
  tempHigh: number | null;
  tempLow: number | null;
  summary: string;
  icon: string;
  rating: Rating;
  score: number;
}

export interface BestWindow {
  start: string;
  end: string;
  days: ForecastDay[];
  totalScore: number;
}

export type RecommendationType =
  | 'tap_now'
  | 'upcoming'
  | 'no_window'
  | 'season_over'
  | 'too_cold'
  | 'off_season';

export interface Recommendation {
  type: RecommendationType;
  message: string;
}

// ── Scoring constants (all in °C) ──────────────────────────────────────────
export const FREEZE_THRESHOLD = 0;
export const THAW_THRESHOLD = 2;
export const IDEAL_LOW_MIN = -7;
export const IDEAL_LOW_MAX = -2;
export const IDEAL_HIGH_MIN = 4;
export const IDEAL_HIGH_MAX = 10;

// ── Scoring logic ──────────────────────────────────────────────────────────

export function scoreDay(tempLow: number, tempHigh: number): DayScore {
  const freezes = tempLow < FREEZE_THRESHOLD;
  const thaws = tempHigh > THAW_THRESHOLD;

  if (!freezes || !thaws) {
    return { rating: 'poor', score: 0 };
  }

  const lowInIdeal = tempLow >= IDEAL_LOW_MIN && tempLow <= IDEAL_LOW_MAX;
  const highInIdeal = tempHigh >= IDEAL_HIGH_MIN && tempHigh <= IDEAL_HIGH_MAX;

  if (lowInIdeal && highInIdeal) {
    return { rating: 'excellent', score: 3 };
  }
  if (lowInIdeal || highInIdeal) {
    return { rating: 'good', score: 2 };
  }
  // Freeze-thaw present but both outside ideal
  return { rating: 'fair', score: 1 };
}

export function findBestWindow(days: ForecastDay[]): BestWindow | null {
  let bestRun: BestWindow | null = null;
  let currentRun: BestWindow | null = null;

  for (const day of days) {
    if (day.score >= 2) {
      // Good or Excellent
      if (!currentRun) {
        currentRun = { start: day.date, end: day.date, days: [day], totalScore: day.score };
      } else {
        currentRun.days.push(day);
        currentRun.totalScore += day.score;
      }
    } else {
      if (currentRun) {
        currentRun.end = currentRun.days[currentRun.days.length - 1].date;
        if (!bestRun || currentRun.days.length > bestRun.days.length ||
            (currentRun.days.length === bestRun.days.length && currentRun.totalScore > bestRun.totalScore)) {
          bestRun = currentRun;
        }
      }
      currentRun = null;
    }
  }
  // Close any trailing run
  if (currentRun) {
    currentRun.end = currentRun.days[currentRun.days.length - 1].date;
    if (!bestRun || currentRun.days.length > bestRun.days.length ||
        (currentRun.days.length === bestRun.days.length && currentRun.totalScore > bestRun.totalScore)) {
      bestRun = currentRun;
    }
  }

  return bestRun;
}

export function generateRecommendation(days: ForecastDay[], bestWindow: BestWindow | null): Recommendation {
  if (!bestWindow || bestWindow.days.length === 0) {
    // Check if it's consistently warm (season over?)
    const allWarm = days.every(d => d.tempLow !== null && d.tempLow > FREEZE_THRESHOLD);
    if (allWarm) {
      return { type: 'season_over', message: 'Season may be over — no freezing nights in the forecast.' };
    }
    // Check if it's consistently frozen
    const allFrozen = days.every(d => d.tempHigh !== null && d.tempHigh <= THAW_THRESHOLD);
    if (allFrozen) {
      return { type: 'too_cold', message: 'Too cold — daytime temperatures aren\'t rising above freezing yet.' };
    }
    return { type: 'no_window', message: 'No strong tapping window in the current forecast.' };
  }

  const startDate = bestWindow.start;
  const isToday = startDate === days[0].date;
  const len = bestWindow.days.length;

  // Single-day windows: not enough for a productive sap run
  if (len === 1) {
    const when = isToday ? 'today' : `coming ${formatDate(startDate)}`;
    return {
      type: 'no_window',
      message: `Only a brief 1-day window ${when} — longer freeze-thaw runs produce much better sap flow.`
    };
  }

  const avgScore = bestWindow.totalScore / len;
  const quality = avgScore >= 2.5 ? 'excellent' : 'good';

  if (isToday) {
    const stretch = len >= 3 ? ' Great stretch for strong sap flow.' : '';
    return {
      type: 'tap_now',
      message: `Tap now — ${quality} conditions for the next ${len} days.${stretch}`
    };
  }

  const startFormatted = formatDate(startDate);
  const windowQuality = len >= 3 ? 'Great' : 'Good';
  return {
    type: 'upcoming',
    message: `${windowQuality} window coming ${startFormatted} — ${len} days of favorable conditions.`
  };
}

// ── Season timing ─────────────────────────────────────────────────────────
//
// The calendar gives a rough expectation of when sap season runs at a given
// latitude; the forecast gets the final say inside "shoulder" bands on
// either side of it. That way a genuinely early (or late) year still gets
// called correctly, but a freak freeze-thaw week in December never does.
//
//   off_pre │ early_shoulder │ in_season (opens → end) │ late_shoulder │ off_post

/** Typical productive life of a taphole on an open spout/bucket before it
 *  dries up (UVM Extension: ~4 weeks; check valves / vacuum run longer). */
export const TAPHOLE_LIFE_DAYS = 28;
/** Slack for cold stretches with no flow when counting back from season end. */
export const OPENS_SLACK_DAYS = 7;
/** How far before the expected opening a sustained forecast run can start the season. */
export const EARLY_SHOULDER_DAYS = 21;
/** How far past the expected season end live freeze-thaw can keep it going. */
export const LATE_SHOULDER_DAYS = 21;
/** Consecutive good+ days the forecast must show to override the calendar early. */
export const SUSTAINED_START_DAYS = 3;
/** The reference dates come from older guidance; start and end have each moved
 *  ~1 week earlier over the last 30 years (Cornell Uihlein Forest records). */
export const CLIMATE_SHIFT_DAYS = 7;

export type SeasonPhase = 'off_pre' | 'early_shoulder' | 'in_season' | 'late_shoulder' | 'off_post';

export interface SeasonInfo {
  /** Earliest date it makes sense to tap (season end − taphole life − slack). */
  opensDate: string;
  tapByDate: string;
  seasonEndDate: string;
  /** Forecast can start the season early from this date. */
  earlyShoulderStart: string;
  /** Forecast can keep the season going until this date. */
  lateShoulderEnd: string;
  message: string;
}

export interface SeasonContext {
  phase: SeasonPhase;
  info: SeasonInfo;
}

interface ReferencePoint {
  lat: number;
  tapByDoy: number;
  seasonEndDoy: number;
}

/** Historical guidance, before CLIMATE_SHIFT_DAYS is applied. */
export const SEASON_REFERENCE_POINTS: readonly ReferencePoint[] = [
  { lat: 39, tapByDoy: 45,  seasonEndDoy: 59  }, // Southern OH/PA — ~Feb 14 / Feb 28
  { lat: 43, tapByDoy: 65,  seasonEndDoy: 79  }, // Wisconsin — ~Mar 6 / Mar 20
  { lat: 45, tapByDoy: 76,  seasonEndDoy: 90  }, // Vermont/NH — ~Mar 17 / Mar 31
  { lat: 47, tapByDoy: 94,  seasonEndDoy: 108 }, // Northern ME/Ontario — ~Apr 4 / Apr 18
  { lat: 49, tapByDoy: 104, seasonEndDoy: 118 }, // Far northern Ontario — ~Apr 14 / Apr 28
];

export function doyToDate(doy: number, year: number): string {
  const d = new Date(year, 0, doy);
  return d.toISOString().split('T')[0];
}

/** Add days to a YYYY-MM-DD date (UTC math, no DST surprises). */
export function addDays(dateStr: string, n: number): string {
  const d = new Date(dateStr + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().split('T')[0];
}

/** Interpolate a reference-point field for a (clamped, absolute) latitude. */
function interpolateDoy(latitude: number, field: 'tapByDoy' | 'seasonEndDoy'): number {
  const pts = SEASON_REFERENCE_POINTS;
  const lat = Math.min(pts[pts.length - 1].lat, Math.max(pts[0].lat, Math.abs(latitude)));
  for (let i = 0; i < pts.length - 1; i++) {
    const lower = pts[i];
    const upper = pts[i + 1];
    if (lat >= lower.lat && lat <= upper.lat) {
      const t = (lat - lower.lat) / (upper.lat - lower.lat);
      return Math.round(lower[field] + t * (upper[field] - lower[field]));
    }
  }
  return pts[pts.length - 1][field];
}

export function getSeasonInfo(latitude: number, year: number): SeasonInfo {
  const tapByDoy = interpolateDoy(latitude, 'tapByDoy') - CLIMATE_SHIFT_DAYS;
  const seasonEndDoy = interpolateDoy(latitude, 'seasonEndDoy') - CLIMATE_SHIFT_DAYS;
  const opensDoy = seasonEndDoy - TAPHOLE_LIFE_DAYS - OPENS_SLACK_DAYS;

  const opensDate = doyToDate(opensDoy, year);
  const tapByDate = doyToDate(tapByDoy, year);
  const seasonEndDate = doyToDate(seasonEndDoy, year);

  const message = `Based on your latitude, sap season typically opens around ${formatDate(opensDate)} `
    + `and wraps up around ${formatDate(seasonEndDate)}. `
    + `Tapholes on open spouts usually run about ${Math.round(TAPHOLE_LIFE_DAYS / 7)} weeks before drying up, `
    + `so tapping much earlier than that risks missing the last runs. `
    + `If you haven't seen an ideal window by ${formatDate(tapByDate)}, tap your trees anyway — `
    + `you'll catch any remaining freeze-thaw cycles.`;

  return {
    opensDate,
    tapByDate,
    seasonEndDate,
    earlyShoulderStart: addDays(opensDate, -EARLY_SHOULDER_DAYS),
    lateShoulderEnd: addDays(seasonEndDate, LATE_SHOULDER_DAYS),
    message,
  };
}

/**
 * Where `today` (YYYY-MM-DD, the location's local date) falls relative to the
 * expected season. Past the late shoulder, the info rolls over to next year's
 * season so the dates shown are always the upcoming ones. Summer and early
 * fall after a season read as off_post; from August on it's off_pre.
 */
export function getSeasonContext(latitude: number, today: string): SeasonContext {
  const year = parseInt(today.slice(0, 4), 10);
  const thisYear = getSeasonInfo(latitude, year);
  const rolledOver = today > thisYear.lateShoulderEnd;
  const info = rolledOver ? getSeasonInfo(latitude, year + 1) : thisYear;

  let phase: SeasonPhase;
  if (today < info.earlyShoulderStart) {
    // Between seasons: spring/summer reads as "over", fall/winter as "too early"
    phase = rolledOver && today < `${year}-08-01` ? 'off_post' : 'off_pre';
  } else if (today < info.opensDate) phase = 'early_shoulder';
  else if (today <= info.seasonEndDate) phase = 'in_season';
  else phase = 'late_shoulder';
  return { phase, info };
}

/**
 * Adjust a forecast-only recommendation for where we are in the season.
 * Inside the expected season the forecast decides; in the shoulders it has
 * to show real evidence; outside them the calendar decides.
 */
export function applySeasonContext(
  rec: Recommendation,
  bestWindow: BestWindow | null,
  season: SeasonContext,
): Recommendation {
  const { phase, info } = season;
  const opens = formatDate(info.opensDate);
  const windowActive = rec.type === 'tap_now' || rec.type === 'upcoming';

  switch (phase) {
    case 'in_season':
      return rec;

    case 'off_pre':
      return {
        type: 'off_season',
        message: `Too early to tap — sap season near you typically opens around ${opens}. `
          + `Freeze-thaw days this early won't carry into a real season.`,
      };

    case 'off_post':
      return {
        type: 'season_over',
        message: `Sap season is over for this year. Next season typically opens around ${opens}.`,
      };

    case 'early_shoulder': {
      const sustained = bestWindow !== null && bestWindow.days.length >= SUSTAINED_START_DAYS;
      if (windowActive && sustained) {
        return {
          type: rec.type,
          message: `Season looks to be starting early. ${rec.message} `
            + `Tapholes on open spouts last about ${Math.round(TAPHOLE_LIFE_DAYS / 7)} weeks, `
            + `so tapping now may cost you some late-season runs.`,
        };
      }
      return {
        type: 'off_season',
        message: `Not yet — sap season near you typically opens around ${opens}. `
          + `Watch for a run of ${SUSTAINED_START_DAYS}+ good freeze-thaw days before tapping early.`,
      };
    }

    case 'late_shoulder':
      if (windowActive) {
        return { type: rec.type, message: `Season is running late. ${rec.message}` };
      }
      if (rec.type === 'too_cold') return rec;
      return {
        type: 'season_over',
        message: `Past the usual end of the season (${formatDate(info.seasonEndDate)}) `
          + `with no strong runs ahead — time to pull your taps.`,
      };
  }
}

export function formatDate(dateStr: string): string {
  const d = new Date(dateStr + 'T12:00:00');
  return d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
}
