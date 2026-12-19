// Sapcast — Cloudflare Worker
// Serves the frontend and proxies/caches weather API requests

import {
  scoreDay,
  findBestWindow,
  generateRecommendation,
  getSeasonContext,
  applySeasonContext,
  type ForecastDay,
  type SeasonInfo,
} from './scoring';
import {
  parsePirateWeatherDaily,
  parseOpenMeteoDaily,
  ensembleDaily,
  type DailyTemp,
} from './weather';

interface Env {
  FORECAST_CACHE: KVNamespace;
  PIRATE_WEATHER_API_KEY: string;
  POSTHOG_API_KEY?: string;
}

interface CurrentConditions {
  temperature: number | null;
  summary: string;
  icon: string;
}

interface SourceDay {
  tempHigh: number;
  tempLow: number;
}

interface ForecastResult {
  current: CurrentConditions;
  today: ForecastDay | null;
  days: ForecastDay[];
  sources: Record<string, Record<string, SourceDay>>; // sourceName -> date -> temps
  bestWindow: {
    startDate: string;
    endDate: string;
    length: number;
    avgScore: number;
  } | null;
  recommendation: { type: string; message: string };
  seasonInfo: SeasonInfo | null;
  cached: boolean;
}

const CACHE_TTL = 10800; // 3 hours in seconds
const GEOCODE_CACHE_TTL = 2592000; // 30 days — postal code coords don't change

// ── Weather source fetchers ────────────────────────────────────────────────

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function fetchPirateWeatherJson(apiKey: string, lat: number, lon: number): Promise<any> {
  const url = `https://api.pirateweather.net/forecast/${apiKey}/${lat},${lon}?units=si&extend=hourly`;
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`Pirate Weather ${resp.status}`);
  return resp.json();
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function fetchOpenMeteoJson(model: string, lat: number, lon: number): Promise<any> {
  const url = `https://api.open-meteo.com/v1/${model}?latitude=${lat}&longitude=${lon}&daily=temperature_2m_max,temperature_2m_min&forecast_days=7&timezone=auto`;
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`Open-Meteo/${model} ${resp.status}`);
  return resp.json();
}

// ── API handler ────────────────────────────────────────────────────────────

async function handleForecast(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const lat = parseFloat(url.searchParams.get('lat') ?? '');
  const lon = parseFloat(url.searchParams.get('lon') ?? '');

  if (isNaN(lat) || isNaN(lon)) {
    return Response.json({ error: 'Missing or invalid lat/lon parameters' }, { status: 400 });
  }

  // Round to 1 decimal for cache key (~11km grid)
  const rlat = Math.round(lat * 10) / 10;
  const rlon = Math.round(lon * 10) / 10;
  const cacheKey = `forecast:${rlat}:${rlon}`;

  // Check KV cache
  if (env.FORECAST_CACHE) {
    const cached = await env.FORECAST_CACHE.get(cacheKey, 'json');
    if (cached) {
      return Response.json({ ...(cached as ForecastResult), cached: true });
    }
  }

  const apiKey = env.PIRATE_WEATHER_API_KEY;
  if (!apiKey) {
    return Response.json({ error: 'API key not configured' }, { status: 500 });
  }

  // Fetch all weather sources in parallel; individual failures are non-fatal
  const [pwResult, ecmwfResult, gemResult, gfsResult] = await Promise.allSettled([
    fetchPirateWeatherJson(apiKey, lat, lon),
    fetchOpenMeteoJson('ecmwf', lat, lon),
    fetchOpenMeteoJson('gem', lat, lon),
    fetchOpenMeteoJson('gfs', lat, lon),
  ]);

  // Current conditions come from Pirate Weather (only source that provides them)
  const pwJson = pwResult.status === 'fulfilled' ? pwResult.value : null;
  const currently = pwJson?.currently ?? {};
  const current: CurrentConditions = {
    temperature: currently.temperature ?? null,
    summary: currently.summary ?? '',
    icon: currently.icon ?? '',
  };

  // Parse each successful source into named DailyTemp arrays then ensemble
  const namedSources: { name: string; days: DailyTemp[] }[] = [];
  if (pwJson) namedSources.push({ name: 'Pirate Weather (US)', days: parsePirateWeatherDaily(pwJson) });
  if (ecmwfResult.status === 'fulfilled') namedSources.push({ name: 'ECMWF (EU)', days: parseOpenMeteoDaily(ecmwfResult.value) });
  if (gemResult.status === 'fulfilled') namedSources.push({ name: 'GEM (Canada)', days: parseOpenMeteoDaily(gemResult.value) });
  if (gfsResult.status === 'fulfilled') namedSources.push({ name: 'GFS (US)', days: parseOpenMeteoDaily(gfsResult.value) });

  if (namedSources.length === 0) {
    return Response.json({ error: 'Failed to reach any weather API' }, { status: 502 });
  }

  const ensembled = ensembleDaily(namedSources.map(s => s.days));

  // Build per-source lookup: sourceName -> date -> { tempHigh, tempLow }
  const sourcesMap: Record<string, Record<string, SourceDay>> = {};
  for (const { name, days: sDays } of namedSources) {
    const byDate: Record<string, SourceDay> = {};
    for (const d of sDays) {
      byDate[d.date] = { tempHigh: d.tempHigh, tempLow: d.tempLow };
    }
    sourcesMap[name] = byDate;
  }

  // Summary and icon come from Pirate Weather; other sources don't provide them
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const pwByDate = new Map<string, { summary: string; icon: string }>();
  if (pwJson) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    for (const d of (pwJson.daily?.data ?? []) as any[]) {
      const date = new Date(d.time * 1000).toISOString().split('T')[0];
      pwByDate.set(date, { summary: d.summary ?? '', icon: d.icon ?? '' });
    }
  }

  const days: ForecastDay[] = ensembled.map(({ date, tempHigh, tempLow }) => {
    const { rating, score } = scoreDay(tempLow, tempHigh);
    const { summary, icon } = pwByDate.get(date) ?? { summary: '', icon: '' };
    return { date, tempHigh, tempLow, summary, icon, rating, score };
  });

  // Find best tapping window and generate recommendation
  const bestWindow = findBestWindow(days);
  const today = days[0]?.date ?? new Date().toISOString().split('T')[0];
  const season = getSeasonContext(lat, today);
  const recommendation = applySeasonContext(generateRecommendation(days, bestWindow), bestWindow, season);
  const seasonInfo = season.info;

  const result: ForecastResult = {
    current,
    today: days[0] || null,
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

  // Store in KV cache
  if (env.FORECAST_CACHE) {
    await env.FORECAST_CACHE.put(cacheKey, JSON.stringify(result), { expirationTtl: CACHE_TTL });
  }

  return Response.json(result);
}

// ── Postal code geocoding ─────────────────────────────────────────────────

async function handleGeocode(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const postalCode = (url.searchParams.get('postalCode') ?? '').trim();
  const country = (url.searchParams.get('country') ?? '').trim().toLowerCase();

  if (!postalCode || !country) {
    return Response.json({ error: 'Missing postalCode or country parameter' }, { status: 400 });
  }

  if (country !== 'us' && country !== 'ca') {
    return Response.json({ error: 'Only US and Canadian postal codes are supported' }, { status: 400 });
  }

  // Normalize: US = 5-digit ZIP, CA = first 3 chars (FSA)
  const normalizedCode = country === 'ca'
    ? postalCode.substring(0, 3).toUpperCase()
    : postalCode.substring(0, 5);

  const cacheKey = `geocode:${country}:${normalizedCode}`;

  // Check KV cache
  if (env.FORECAST_CACHE) {
    const cached = await env.FORECAST_CACHE.get(cacheKey);
    if (cached) {
      const result = JSON.parse(cached);
      return Response.json({ ...result, cached: true });
    }
  }

  // Fetch from Zippopotam.us
  const apiUrl = `https://api.zippopotam.us/${country}/${normalizedCode}`;
  const resp = await fetch(apiUrl);

  if (!resp.ok) {
    return Response.json({ error: 'Postal code not found' }, { status: 404 });
  }

  const data: Record<string, unknown> = await resp.json();
  const places = data.places as Array<Record<string, string>> | undefined;

  if (!places || places.length === 0) {
    return Response.json({ error: 'Postal code not found' }, { status: 404 });
  }

  const place = places[0];
  const result = {
    lat: parseFloat(place.latitude),
    lon: parseFloat(place.longitude),
    placeName: place['place name'],
    state: place['state abbreviation'] || place.state,
  };

  // Cache in KV
  if (env.FORECAST_CACHE) {
    await env.FORECAST_CACHE.put(cacheKey, JSON.stringify(result), { expirationTtl: GEOCODE_CACHE_TTL });
  }

  return Response.json({ ...result, cached: false });
}

// ── Demo scenarios ─────────────────────────────────────────────────────────
//
// Canned data for the hosted /demo page. Sapcast is only useful during the
// few-week tapping season — outside it there's no freeze-thaw to show a
// first-time visitor, so the live forecast can't make the case for itself.
// These scenarios push fabricated but plausible temperatures through the
// real scoring/ensemble code (scoreDay, findBestWindow,
// generateRecommendation, getSeasonInfo, ensembleDaily), so every rating,
// recommendation and date the demo shows is what the production code
// actually computes — only the temperatures are made up. Ported from
// demo/demo-server.mjs, which uses the same scenarios to generate the
// screenshots in DEMO.md.

const DEMO_TODAY = '2026-03-10';
const DEMO_LAT = 45.35; // Ottawa valley — a mid-range sugarbush latitude

const DEMO_SOURCE_NAMES = ['Pirate Weather (US)', 'ECMWF (EU)', 'GEM (Canada)', 'GFS (US)'];

// Per-model spread around each scenario's [low, high]. Offsets sum to zero so
// the ensemble average lands exactly on the intended temperature.
const DEMO_LOW_OFFSETS = [-0.9, 0.4, 1.1, -0.6];
const DEMO_HIGH_OFFSETS = [0.7, -1.2, 0.8, -0.3];

interface DemoScenario {
  label: string;
  current: CurrentConditions;
  today?: string; // defaults to DEMO_TODAY — set to show other season phases
  temps: [number, number][]; // [low, high] per day, °C
  summaries: string[];
}

const DEMO_SCENARIOS: Record<string, DemoScenario> = {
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

function buildDemoForecast(name: string): ForecastResult {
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

  const sourcesMap: Record<string, Record<string, SourceDay>> = {};
  for (const { name: sourceName, days: sDays } of namedSources) {
    const byDate: Record<string, SourceDay> = {};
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

// ── Frontend HTML ──────────────────────────────────────────────────────────

const PAGE_STYLES = `
  *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }

  body {
    font-family: 'Outfit', -apple-system, BlinkMacSystemFont, sans-serif;
    background: #f5f0eb;
    color: #2c2520;
    line-height: 1.5;
    min-height: 100vh;
  }

  .container {
    max-width: 880px;
    margin: 0 auto;
    padding: 20px 16px;
  }

  header {
    text-align: center;
    margin-bottom: 16px;
  }

  header h1 {
    font-family: 'Fraunces', Georgia, serif;
    font-size: 2rem;
    font-weight: 700;
    color: #5C3D2E;
    letter-spacing: -0.02em;
  }

  header p {
    color: #6d6157;
    font-size: 0.9rem;
    margin-top: 2px;
  }

  .header-bar {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 12px;
    margin-top: 10px;
  }

  .header-current {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    margin-top: 6px;
    font-size: 0.88rem;
    color: #6d6157;
  }

  .header-current .header-temp {
    font-family: 'Fraunces', Georgia, serif;
    font-size: 1.1rem;
    font-weight: 700;
    color: #2c2520;
  }

  .header-current .header-sep {
    color: #d4cdc6;
  }

  .loc-text {
    font-size: 0.82rem;
    color: #6d6157;
    font-weight: 500;
  }

  .change-location-btn {
    background: none;
    border: none;
    padding: 0;
    font-family: inherit;
    font-size: 0.78rem;
    color: #6d6157;
    cursor: pointer;
    text-decoration: underline;
    text-underline-offset: 2px;
  }

  .change-location-btn:hover {
    color: #5C3D2E;
  }

  #location-override {
    margin-top: 12px;
    text-align: center;
  }

  .override-divider {
    margin-top: 10px;
    font-size: 0.78rem;
    color: #8a7b6e;
  }

  .use-gps-btn {
    background: none;
    border: none;
    padding: 0;
    font-family: inherit;
    font-size: inherit;
    color: #6d6157;
    cursor: pointer;
    text-decoration: underline;
    text-underline-offset: 2px;
  }

  .use-gps-btn:hover {
    color: #5C3D2E;
  }

  .override-error {
    margin-top: 6px;
    font-size: 0.78rem;
    color: #d63031;
  }

  .map-container {
    border-radius: 10px;
    overflow: hidden;
    box-shadow: 0 1px 3px rgba(0,0,0,0.06);
    height: 100px;
    margin-bottom: 12px;
    pointer-events: none;
  }

  .map-container iframe {
    border-radius: 10px;
    display: block;
  }

  .unit-toggle {
    display: flex;
    gap: 2px;
    background: #f5f0eb;
    border-radius: 6px;
    padding: 2px;
  }

  .unit-toggle button {
    border: none;
    background: transparent;
    padding: 4px 10px;
    border-radius: 5px;
    cursor: pointer;
    font-family: inherit;
    font-size: 0.82rem;
    color: #6d6157;
    font-weight: 500;
    transition: all 0.15s;
  }

  .unit-toggle button.active {
    background: #fff;
    color: #2c2520;
    box-shadow: 0 1px 2px rgba(0,0,0,0.08);
  }

  .card {
    background: #fff;
    border-radius: 12px;
    padding: 16px 18px;
    margin-bottom: 12px;
    box-shadow: 0 1px 3px rgba(0,0,0,0.06);
  }

  .card h2 {
    font-size: 0.72rem;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: #6d6157;
    margin-bottom: 10px;
    font-weight: 600;
  }

  .recommendation-box {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    padding: 14px;
    border-radius: 10px;
    font-size: 0.9rem;
    line-height: 1.45;
  }

  .recommendation-box .rec-icon {
    font-size: 1.4rem;
    flex-shrink: 0;
  }

  .rec-tap_now { background: #d4edda; }
  .rec-upcoming { background: #fff3cd; }
  .rec-no_window { background: #f5f0eb; }
  .rec-season_over { background: #fde8e8; }
  .rec-too_cold { background: #e8f0fd; }
  .rec-off_season { background: #ece8f5; }

  .season-info-box {
    padding: 14px;
    border-radius: 10px;
    background: #f5f0eb;
    border-left: 3px solid #C67A3C;
    font-size: 0.9rem;
    line-height: 1.45;
  }

  .season-info-dates {
    margin-top: 8px;
    font-size: 0.82rem;
    color: #6d6157;
    display: flex;
    gap: 16px;
    flex-wrap: wrap;
  }

  .season-info-dates strong {
    color: #5C3D2E;
  }

  .forecast-card {
    margin-bottom: 12px;
  }

  .forecast-subtitle {
    font-size: 0.78rem;
    color: #a89a8e;
    margin: -2px 0 8px;
  }

  .forecast-list {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .forecast-day {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 8px 12px;
    background: #faf8f6;
    border-radius: 8px;
    font-size: 0.85rem;
    border-left: 3px solid transparent;
  }

  .forecast-day.excellent { border-left-color: #00b894; }
  .forecast-day.good { border-left-color: #00cec9; }
  .forecast-day.fair { border-left-color: #fdcb6e; }
  .forecast-day.poor { border-left-color: #e8e3de; }

  .forecast-day .day-name {
    font-weight: 600;
    min-width: 90px;
  }

  .forecast-day .temps {
    color: #6d6157;
    min-width: 120px;
    display: inline-flex;
    align-items: center;
  }

  .forecast-day .temp-low {
    text-align: right;
    min-width: 36px;
  }

  .forecast-day .temp-arrow {
    margin: 0 4px;
  }

  .forecast-day .temp-high {
    min-width: 36px;
  }

  .forecast-day .day-rating {
    font-weight: 600;
    font-size: 0.75rem;
    text-transform: uppercase;
    letter-spacing: 0.03em;
    min-width: 70px;
    text-align: right;
  }

  .day-rating.excellent { color: #007a56; }
  .day-rating.good { color: #008380; }
  .day-rating.fair { color: #c24726; }
  .day-rating.poor { color: #6b7a82; }

  .forecast-day-wrapper {
    display: flex;
    flex-direction: column;
  }

  .forecast-day { cursor: pointer; user-select: none; }

  .source-detail {
    display: none;
    padding: 4px 12px 8px 18px;
    background: #f4f1ed;
    border-radius: 0 0 8px 8px;
    margin-top: -4px;
    font-size: 0.78rem;
    color: #6d6157;
  }

  .source-detail.open { display: block; }

  .source-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 3px 0;
  }

  .source-row .source-name {
    min-width: 110px;
    font-weight: 500;
    color: #5C3D2E;
  }

  .source-row .source-temps {
    min-width: 120px;
    display: inline-flex;
    align-items: center;
  }

  .source-row .source-temps .temp-low { text-align: right; min-width: 36px; }
  .source-row .source-temps .temp-arrow { margin: 0 4px; }
  .source-row .source-temps .temp-high { min-width: 36px; }


  .how-it-works {
    margin-bottom: 12px;
  }

  .how-it-works h3 {
    font-size: 0.9rem;
    margin-bottom: 6px;
    color: #5C3D2E;
    font-weight: 600;
  }

  .how-it-works p, .how-it-works li {
    font-size: 0.84rem;
    color: #6d6157;
    margin-bottom: 4px;
  }

  .how-it-works ul {
    padding-left: 18px;
  }

  .tapping-guides {
    margin-bottom: 12px;
  }

  .tapping-guides h3 {
    font-size: 0.9rem;
    margin-bottom: 6px;
    color: #5C3D2E;
    font-weight: 600;
  }

  .tapping-guides p, .tapping-guides li {
    font-size: 0.84rem;
    color: #6d6157;
    margin-bottom: 4px;
  }

  .tapping-guides ul {
    padding-left: 18px;
  }

  .tapping-guides a {
    color: #5C3D2E;
    text-decoration: underline;
    text-underline-offset: 2px;
  }

  .tapping-guides a:hover {
    text-decoration: underline;
    text-decoration-thickness: 2px;
  }

  footer {
    margin-top: 24px;
    padding: 16px 0;
    border-top: 1px solid #e8e3de;
    font-size: 0.78rem;
    color: #6d6157;
  }

  footer h2 {
    font-size: 0.72rem;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: #5C3D2E;
    margin-bottom: 10px;
    font-weight: 600;
  }

  footer ul {
    list-style: none;
    padding: 0;
  }

  footer li {
    margin-bottom: 6px;
    line-height: 1.4;
  }

  footer a {
    color: #5C3D2E;
    text-decoration: underline;
    text-underline-offset: 2px;
  }

  footer a:hover {
    text-decoration: underline;
    text-decoration-thickness: 2px;
  }

  footer .footer-note {
    margin-top: 12px;
    font-size: 0.75rem;
    color: #6d6157;
  }

  .loading, .error-state {
    text-align: center;
    padding: 48px 16px;
  }

  .loading p {
    margin-top: 16px;
    color: #6d6157;
  }

  .sap-loader {
    display: flex;
    flex-direction: column;
    align-items: center;
  }

  .sap-loader .leaf {
    font-size: 2.2rem;
    animation: leafBob 1.5s ease-in-out infinite;
    filter: drop-shadow(0 2px 4px rgba(92,61,46,0.2));
  }

  .sap-loader .drops {
    display: flex;
    gap: 6px;
    margin-top: 6px;
  }

  .sap-loader .drop {
    width: 6px;
    height: 6px;
    background: #C67A3C;
    border-radius: 50%;
    animation: sapDrop 1.2s ease-in-out infinite;
  }

  .sap-loader .drop:nth-child(2) { animation-delay: 0.2s; }
  .sap-loader .drop:nth-child(3) { animation-delay: 0.4s; }

  @keyframes leafBob {
    0%, 100% { transform: translateY(0) rotate(0deg); }
    50% { transform: translateY(-6px) rotate(5deg); }
  }

  @keyframes sapDrop {
    0%, 100% { opacity: 0.3; transform: scale(0.8); }
    50% { opacity: 1; transform: scale(1.3); }
  }

  .error-state p {
    color: #d63031;
    margin-bottom: 12px;
  }

  .error-state button {
    padding: 8px 20px;
    background: #5C3D2E;
    color: #fff;
    border: none;
    border-radius: 6px;
    cursor: pointer;
    font-family: inherit;
    font-size: 0.88rem;
    font-weight: 500;
  }

  .window-dates {
    font-weight: 600;
    font-size: 0.9rem;
    margin-bottom: 2px;
  }

  .window-detail {
    font-size: 0.84rem;
    color: #6d6157;
  }

  /* Staggered content reveal */
  @keyframes fadeSlideIn {
    from { opacity: 0; transform: translateY(14px); }
    to { opacity: 1; transform: translateY(0); }
  }

  #forecast-results .map-container,
  #forecast-results #recommendation-card,
  #forecast-results #season-info-card,
  #forecast-results .forecast-card {
    animation: fadeSlideIn 0.45s ease-out both;
  }

  #forecast-results .map-container { animation-delay: 0s; }
  #forecast-results #recommendation-card { animation-delay: 0.08s; }
  #forecast-results #season-info-card { animation-delay: 0.16s; }
  #forecast-results .forecast-card { animation-delay: 0.24s; }

  .noscript-notice {
    background: #fff;
    border-radius: 12px;
    padding: 16px 18px;
    margin-bottom: 12px;
    box-shadow: 0 1px 3px rgba(0,0,0,0.06);
    border-left: 4px solid #5C3D2E;
    font-size: 0.88rem;
    color: #5C3D2E;
  }

  .noscript-notice p {
    margin-bottom: 4px;
  }

  .noscript-notice p:last-child {
    margin-bottom: 0;
    color: #6d6157;
  }

  /* Card hover lift */
  .card {
    transition: box-shadow 0.2s, transform 0.2s;
  }

  .card:hover {
    box-shadow: 0 6px 16px rgba(92,61,46,0.1);
    transform: translateY(-2px);
  }

  /* Forecast row hover */
  .forecast-day {
    transition: transform 0.15s, background 0.15s, box-shadow 0.15s;
    cursor: pointer;
  }

  .forecast-day:hover {
    background: #f0ece7;
    transform: scale(1.01);
    box-shadow: 0 2px 6px rgba(0,0,0,0.04);
  }

  /* Maple leaf header decoration */
  header h1::before {
    content: '\\1F341';
    display: inline-block;
    margin-right: 6px;
    font-size: 1.5rem;
    vertical-align: middle;
    animation: leafSway 3s ease-in-out infinite;
  }

  @keyframes leafSway {
    0%, 100% { transform: rotate(-8deg); }
    50% { transform: rotate(8deg); }
  }

  /* Unit toggle hover */
  .unit-toggle button:not(.active):hover {
    color: #5C3D2E;
    background: rgba(255,255,255,0.5);
  }

  /* Error button interaction */
  .error-state button {
    transition: background 0.15s, transform 0.1s;
  }

  .error-state button:hover {
    background: #7B5440;
  }

  .error-state button:active {
    transform: scale(0.97);
  }

  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    margin: -1px;
    overflow: hidden;
    clip: rect(0, 0, 0, 0);
    white-space: nowrap;
    border: 0;
  }

  .permission-hint {
    margin: 20px auto 0;
    padding: 12px 16px;
    background: #fff;
    border-radius: 10px;
    border-left: 3px solid #C67A3C;
    font-size: 0.84rem;
    color: #6d6157;
    text-align: left;
    max-width: 340px;
    animation: fadeSlideIn 0.35s ease-out both;
  }

  .permission-hint strong {
    color: #5C3D2E;
    display: block;
    margin-bottom: 4px;
    font-size: 0.88rem;
  }

  .permission-hint a {
    color: #5C3D2E;
    text-decoration: underline;
    text-underline-offset: 2px;
  }

  .permission-hint a:hover {
    text-decoration-thickness: 2px;
  }

  @media (max-width: 680px) {
    .forecast-day { flex-wrap: wrap; gap: 4px; }
    .forecast-day .temps { min-width: auto; }
    .source-row { flex-wrap: wrap; gap: 2px; }
    .source-row .source-name { min-width: auto; }
    .source-row .source-temps { min-width: auto; }
    .container { padding: 16px 12px; }
  }

  .feedback-collapsible {
    background: #fff;
    border-radius: 12px;
    margin-bottom: 12px;
    box-shadow: 0 1px 3px rgba(0,0,0,0.06);
    transition: box-shadow 0.2s, transform 0.2s;
  }

  .feedback-collapsible:hover {
    box-shadow: 0 6px 16px rgba(92,61,46,0.1);
    transform: translateY(-2px);
  }

  .feedback-toggle {
    padding: 14px 18px;
    font-size: 0.82rem;
    font-weight: 600;
    color: #5C3D2E;
    cursor: pointer;
    list-style: none;
    display: flex;
    align-items: center;
    gap: 6px;
    user-select: none;
  }

  .feedback-toggle::-webkit-details-marker { display: none; }

  .feedback-toggle::after {
    content: '›';
    margin-left: auto;
    font-size: 1.1rem;
    font-weight: 400;
    color: #6d6157;
    transition: transform 0.2s;
    display: inline-block;
  }

  details[open] .feedback-toggle::after {
    transform: rotate(90deg);
  }

  .feedback-inner {
    padding: 0 18px 16px;
  }

  .feedback-callout {
    font-size: 0.84rem;
    color: #6d6157;
    line-height: 1.5;
    margin-bottom: 14px;
    padding: 10px 12px;
    background: #f5f0eb;
    border-radius: 8px;
    border-left: 3px solid #C67A3C;
  }

  .feedback-prompt {
    font-size: 0.82rem;
    color: #6d6157;
    margin-bottom: 8px;
  }

  .feedback-buttons {
    display: flex;
    gap: 8px;
    margin-bottom: 10px;
  }

  .feedback-btn {
    padding: 6px 14px;
    border: 1px solid #d4cdc6;
    background: #fff;
    border-radius: 20px;
    cursor: pointer;
    font-family: inherit;
    font-size: 0.82rem;
    color: #2c2520;
    transition: background 0.15s, border-color 0.15s;
  }

  .feedback-btn:hover {
    background: #f5f0eb;
    border-color: #5C3D2E;
  }

  .feedback-btn.selected {
    background: #5C3D2E;
    border-color: #5C3D2E;
    color: #fff;
  }

  .feedback-detail textarea {
    width: 100%;
    padding: 8px 10px;
    border: 1px solid #d4cdc6;
    border-radius: 8px;
    font-family: inherit;
    font-size: 0.82rem;
    color: #2c2520;
    resize: vertical;
    background: #fff;
    margin-bottom: 6px;
  }

  .feedback-detail textarea:focus {
    outline: none;
    border-color: #5C3D2E;
  }

  .feedback-submit-btn {
    padding: 6px 14px;
    background: #5C3D2E;
    color: #fff;
    border: none;
    border-radius: 6px;
    cursor: pointer;
    font-family: inherit;
    font-size: 0.82rem;
    font-weight: 500;
    transition: background 0.15s;
  }

  .feedback-submit-btn:hover {
    background: #7B5440;
  }

  .feedback-thanks {
    font-size: 0.82rem;
    color: #5C3D2E;
    font-weight: 500;
    margin-bottom: 6px;
  }

  .feedback-change-btn {
    background: none;
    border: none;
    padding: 0;
    font-family: inherit;
    font-size: 0.82rem;
    color: #6d6157;
    cursor: pointer;
    text-decoration: underline;
    text-underline-offset: 2px;
  }

  .feedback-change-btn:hover {
    color: #5C3D2E;
  }

  .postal-fallback {
    margin-top: 18px;
    text-align: center;
    font-size: 0.88rem;
    color: #6d6157;
  }

  .postal-fallback p {
    margin: 0 0 10px;
  }

  .postal-form {
    display: inline-flex;
    gap: 8px;
    align-items: center;
    flex-wrap: wrap;
    justify-content: center;
  }

  .postal-form input {
    padding: 8px 12px;
    border: 1.5px solid #c2b8a3;
    border-radius: 8px;
    font-family: inherit;
    font-size: 16px;
    width: 120px;
    background: #fff;
    color: #3e2f23;
  }

  .postal-form input:focus {
    outline: none;
    border-color: #8B6F47;
    box-shadow: 0 0 0 2px rgba(139, 111, 71, 0.15);
  }

  .postal-form button {
    padding: 8px 16px;
    background: #8B6F47;
    color: #fff;
    border: none;
    border-radius: 8px;
    font-family: inherit;
    font-size: 0.88rem;
    font-weight: 500;
    cursor: pointer;
    transition: background 0.15s;
  }

  .postal-form button:hover {
    background: #7B5440;
  }

  .postal-divider {
    display: flex;
    align-items: center;
    gap: 12px;
    margin: 16px 0 4px;
    color: #a89a8a;
    font-size: 0.82rem;
  }

  .postal-divider::before,
  .postal-divider::after {
    content: '';
    flex: 1;
    height: 1px;
    background: #d5cfc6;
  }
`;

const HOW_IT_WORKS_HTML = `
      <div class="card how-it-works">
        <h2>How It Works</h2>
        <h3>The Freeze-Thaw Cycle</h3>
        <p>Maple sap flows when nighttime temperatures drop below freezing and daytime
           temperatures rise above freezing. This creates pressure changes inside the
           tree that push sap through the tap.</p>
        <h3>What the Ratings Mean</h3>
        <ul>
          <li><strong>Excellent:</strong> Ideal freeze-thaw — overnight lows of -7°C to -2°C with daytime highs of 4°C to 10°C.</li>
          <li><strong>Good:</strong> Solid freeze-thaw cycle — freezes overnight, thaws above 2°C during the day.</li>
          <li><strong>Fair:</strong> Marginal — some freeze-thaw activity but temperatures are outside the ideal range.</li>
          <li><strong>Poor:</strong> No freeze-thaw cycle — either too warm (no freeze) or too cold (no thaw).</li>
        </ul>
        <h3>Consecutive Days Matter</h3>
        <p>The best sap runs happen during extended stretches of freeze-thaw days. A
           single good day produces less sap than a 5-day run. The "Best Tapping Window"
           highlights the longest stretch of good-or-better conditions in the forecast.</p>
      </div>
`;

const TAPPING_GUIDES_HTML = `
      <div class="card tapping-guides">
        <h2>Tapping Guides</h2>
        <h3>Choosing &amp; Tapping a Tree</h3>
        <p>Pick a healthy sugar maple at least 30 cm (12 in) in diameter. Place
           the tap above a large root or below a large branch on the south-facing
           side for the earliest flow.</p>
        <ul>
          <li><strong>Tree size:</strong> 12–18 in diameter supports one tap; larger than 18 in can take two (<a href="https://vermontevaporator.com/diy-maple-syrup-how-to-tap-2/" target="_blank" rel="noopener">Vermont Evaporator Co.</a>).</li>
          <li><strong>Drill:</strong> Use a 5/16″ or 7/16″ bit, about 5 cm (2 in) deep at a slight upward angle.</li>
          <li><strong>Check your shavings:</strong> Light-coloured chips mean healthy sapwood — dark shavings mean pick a different spot (<a href="https://tapmytrees.com/tap-tree/" target="_blank" rel="noopener">Tap My Trees</a>).</li>
        </ul>
        <h3>Collecting &amp; Boiling</h3>
        <p>Hang a food-safe, lidded bucket or attach tubing to the spile. Collect
           sap daily and refrigerate it — sap spoils quickly above freezing.</p>
        <ul>
          <li><strong>Ratio:</strong> It takes roughly 40 litres of sap to make 1 litre of syrup.</li>
          <li><strong>Boil outdoors:</strong> The steam will peel wallpaper indoors (<a href="https://www.almanac.com/making-maple-syrup-answering-common-questions" target="_blank" rel="noopener">Old Farmer's Almanac</a>).</li>
        </ul>
        <h3>When to Pull Your Taps</h3>
        <p>Without the freeze-thaw cycle, sap flow stops. Watch for these signs
           that the season is over:</p>
        <ul>
          <li><strong>No more freezing nights:</strong> Once temperatures stay above freezing consistently, flow dries up (<a href="https://www.motherearthnews.com/homesteading-and-livestock/end-of-maple-tapping-season-zbcz1503/" target="_blank" rel="noopener">Mother Earth News</a>).</li>
          <li><strong>Bud break:</strong> Once buds appear on the branches, sap develops an off "buddy" flavour that won't make good syrup. Pull your spiles before buds open.</li>
        </ul>
        <h3>End-of-Season Cleanup</h3>
        <p>Remove spiles with pliers and let tap holes heal on their own — don't
           plug them.</p>
        <ul>
          <li><strong>Clean equipment:</strong> Scrub with dilute bleach (1 part unscented bleach to 20 parts water), then triple-rinse with hot water (<a href="https://tapmytrees.com/cleanup/" target="_blank" rel="noopener">Tap My Trees</a>).</li>
          <li><strong>Store dry:</strong> Keep spiles, buckets, and lids in a dry, dust-free place until next season (<a href="https://vermontevaporator.com/end-of-season-clean-up-pulling-taps-and-flushing-lines/" target="_blank" rel="noopener">Vermont Evaporator Co.</a>).</li>
        </ul>
      </div>
`;

const SOURCES_FOOTER_HTML = `
      <h2>Sources &amp; Further Reading</h2>
      <ul>
        <li>
          Tyree, M.T. (1983). "Maple Sap Uptake, Exudation, and Pressure Changes
          Correlated with Freezing Exotherms and Thawing Endotherms."
          <em>Plant Physiology</em>, 73(2), 277–285.
          <a href="https://pmc.ncbi.nlm.nih.gov/articles/PMC1066453/" target="_blank" rel="noopener">PMC</a>
        </li>
        <li>
          Rapp, J.M. et al. (2019). "Finding the Sweet Spot: Shifting Optimal
          Climate for Maple Syrup Production in North America."
          <em>Forest Ecology and Management</em>.
          <a href="https://www.sciencedirect.com/science/article/pii/S0378112719303019" target="_blank" rel="noopener">ScienceDirect</a>
        </li>
        <li>
          Graf, I. et al. (2024). "Experimental and Computational Comparison of
          Freeze–Thaw-Induced Pressure Generation in Red and Sugar Maple."
          <em>Tree Physiology</em>, 44(4).
          <a href="https://pmc.ncbi.nlm.nih.gov/articles/PMC11448476/" target="_blank" rel="noopener">PMC</a>
        </li>
        <li>
          <a href="https://www.uvm.edu/cals/proctor-maple-research-center" target="_blank" rel="noopener">UVM Proctor Maple Research Center</a>
          — the oldest maple research center in the world (est. 1946)
        </li>
        <li>
          <a href="https://blogs.cornell.edu/cornellmaple/" target="_blank" rel="noopener">Cornell Sugar Maple Research &amp; Extension Program</a>
          — production research and climate monitoring
        </li>
        <li>
          <a href="https://www.massmaple.org/about-maple-syrup/how-sugar-maple-trees-work/" target="_blank" rel="noopener">Massachusetts Maple Producers Association</a>
          — how sugar maple trees work
        </li>
        <li>
          <a href="https://umaine.edu/ecologyandenvironmentalsciences/2014/02/19/making-sense-of-maple-syrup/" target="_blank" rel="noopener">University of Maine</a>
          — making sense of maple syrup
        </li>
      </ul>
      <p class="footer-note">
        Weather data provided by <a href="https://pirateweather.net/" target="_blank" rel="noopener">Pirate Weather</a>
        and <a href="https://open-meteo.com/" target="_blank" rel="noopener">Open-Meteo</a> (ECMWF/EU, GEM/Canada, GFS/US models).
      </p>
      <p class="footer-note">
        Built with care for 3 out of 52 weeks per year by <a href="https://grantlucas.com/projects/sapcast/" target="_blank" rel="noopener">Grant Lucas</a>.
      </p>
`;

function posthogSnippet(posthogKey?: string): string {
  return posthogKey
    ? `<script>!function(t,e){var o,n,p,r;e.__SV||(window.posthog=e,e._i=[],e.init=function(i,s,a){function g(t,e){var o=e.split(".");2==o.length&&(t=t[o[0]],e=o[1]);t[e]=function(){t.push([e].concat(Array.prototype.slice.call(arguments,0)))}}(p=t.createElement("script")).type="text/javascript",p.crossOrigin="anonymous",p.async=!0,p.src=s.api_host.replace(".i.posthog.com","-assets.i.posthog.com")+"/static/array.js",(r=t.getElementsByTagName("script")[0]).parentNode.insertBefore(p,r);var u=e;for(void 0!==a?u=e[a]=[]:a="posthog",u.people=u.people||[],u.toString=function(t){var e="posthog";return"posthog"!==a&&(e+="."+a),t||(e+=" (stub)"),e},u.people.toString=function(){return u.toString(1)+" (stub)"},o="capture identify alias people.set people.set_once set_config register register_once unregister opt_out_capturing has_opted_out_capturing opt_in_capturing reset isFeatureEnabled onFeatureFlags getFeatureFlag getFeatureFlagPayload reloadFeatureFlags group updateEarlyAccessFeatureEnrollment getEarlyAccessFeatures getActiveMatchingSurveys getSurveys getNextSurveyStep onSessionId setPersonPropertiesForFlags".split(" "),n=0;n<o.length;n++)g(u,o[n]);e._i.push([i,s,a])},e.__SV=1)}(document,window.posthog||[]);posthog.init('${posthogKey}',{api_host:'https://us.i.posthog.com',person_profiles:'identified_only'})</script>`
    : '';
}

function getHTML(posthogKey?: string): string {
  const phSnippet = posthogSnippet(posthogKey);
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><text y='.9em' font-size='90'>🍁</text></svg>">
<title>Sapcast — Maple Sap Tapping Forecast</title>
<meta name="description" content="Free maple sap tapping forecast. Uses your location and 7-day weather data to analyze freeze-thaw cycles and recommend the best days to tap sugar maple trees.">
<meta property="og:title" content="Sapcast — Maple Sap Tapping Forecast">
<meta property="og:description" content="Analyze 7-day freeze-thaw cycles to find the best days for tapping sugar maple trees. Free, location-based forecast.">
<meta property="og:type" content="website">
<meta name="twitter:card" content="summary">
<meta name="twitter:title" content="Sapcast — Maple Sap Tapping Forecast">
<meta name="twitter:description" content="Analyze 7-day freeze-thaw cycles to find the best days for tapping sugar maple trees. Free, location-based forecast.">
<script type="application/ld+json">
{
  "@context": "https://schema.org",
  "@graph": [
    {
      "@type": "WebApplication",
      "name": "Sapcast",
      "description": "Free maple sap tapping forecast that analyzes 7-day freeze-thaw cycles to recommend the best days to tap sugar maple trees.",
      "applicationCategory": "WeatherApplication",
      "operatingSystem": "Any",
      "offers": {
        "@type": "Offer",
        "price": "0",
        "priceCurrency": "USD"
      }
    },
    {
      "@type": "HowTo",
      "name": "How to Tap Maple Trees",
      "description": "A step-by-step guide to tapping sugar maple trees for sap collection and syrup production.",
      "step": [
        {
          "@type": "HowToStep",
          "name": "Choose a tree",
          "text": "Pick a healthy sugar maple at least 30 cm (12 in) in diameter. A tree 12-18 in diameter supports one tap; larger than 18 in can take two."
        },
        {
          "@type": "HowToStep",
          "name": "Drill the tap hole",
          "text": "Use a 5/16 or 7/16 inch bit, about 5 cm (2 in) deep at a slight upward angle. Place the tap above a large root or below a large branch on the south-facing side."
        },
        {
          "@type": "HowToStep",
          "name": "Check your shavings",
          "text": "Light-coloured chips mean healthy sapwood. Dark shavings mean pick a different spot."
        },
        {
          "@type": "HowToStep",
          "name": "Collect sap",
          "text": "Hang a food-safe, lidded bucket or attach tubing to the spile. Collect sap daily and refrigerate it — sap spoils quickly above freezing."
        },
        {
          "@type": "HowToStep",
          "name": "Boil into syrup",
          "text": "It takes roughly 40 litres of sap to make 1 litre of syrup. Boil outdoors — the steam will peel wallpaper indoors."
        },
        {
          "@type": "HowToStep",
          "name": "Pull taps at end of season",
          "text": "Once temperatures stay above freezing consistently or buds appear on branches, pull your spiles. Remove spiles with pliers and let tap holes heal on their own."
        }
      ]
    },
    {
      "@type": "FAQPage",
      "mainEntity": [
        {
          "@type": "Question",
          "name": "What is the freeze-thaw cycle for maple sap?",
          "acceptedAnswer": {
            "@type": "Answer",
            "text": "Maple sap flows when nighttime temperatures drop below freezing and daytime temperatures rise above freezing. This creates pressure changes inside the tree that push sap through the tap. Ideal conditions are overnight lows of -7\\u00b0C to -2\\u00b0C with daytime highs of 4\\u00b0C to 10\\u00b0C."
          }
        },
        {
          "@type": "Question",
          "name": "When is the best time to tap maple trees?",
          "acceptedAnswer": {
            "@type": "Answer",
            "text": "The best sap runs happen during extended stretches of freeze-thaw days, typically in late winter to early spring. A single good day produces less sap than a 5-day run of consecutive freeze-thaw cycles."
          }
        },
        {
          "@type": "Question",
          "name": "When should I stop tapping and pull my spiles?",
          "acceptedAnswer": {
            "@type": "Answer",
            "text": "Pull your taps when temperatures stay above freezing consistently (ending the freeze-thaw cycle) or when buds appear on the branches. Budding sap develops an off 'buddy' flavour that won't make good syrup."
          }
        }
      ]
    }
  ]
}
</script>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="preload" as="style" href="https://fonts.googleapis.com/css2?family=Fraunces:opsz,wght@9..144,400;9..144,700&family=Outfit:wght@400;500;600;700&display=swap">
<link href="https://fonts.googleapis.com/css2?family=Fraunces:opsz,wght@9..144,400;9..144,700&family=Outfit:wght@400;500;600;700&display=swap" rel="stylesheet" media="print" onload="this.media='all'">
<noscript><link href="https://fonts.googleapis.com/css2?family=Fraunces:opsz,wght@9..144,400;9..144,700&family=Outfit:wght@400;500;600;700&display=swap" rel="stylesheet"></noscript>
${phSnippet}
<style>${PAGE_STYLES}</style>
</head>
<body>
<div class="container">
  <header>
    <h1>Sapcast</h1>
    <p>Ditch the 🔮 — let real forecast data tell you when to tap</p>
    <p style="margin-top:6px;"><a href="/demo" style="color:#6d6157;font-size:0.82rem;text-decoration:underline;text-underline-offset:2px;">New here? See a working example →</a></p>
    <div class="header-bar" id="header-bar" style="display:none;">
      <span class="loc-text" id="loc-text"></span>
      <button class="change-location-btn" onclick="toggleLocationOverride()">Change location</button>
      <div class="unit-toggle">
        <button id="btn-c" class="active" onclick="setUnit('C')">°C</button>
        <button id="btn-f" onclick="setUnit('F')">°F</button>
      </div>
    </div>
    <div class="header-current" id="header-current" style="display:none;">
      <span class="header-temp" id="current-temp"></span>
      <span class="header-sep">&middot;</span>
      <span id="current-summary"></span>
    </div>
    <div id="location-override" style="display:none;">
      <div class="postal-form">
        <input type="text" id="postal-code-override" placeholder="e.g. 05602 or K1A" aria-label="ZIP or postal code" autocomplete="postal-code">
        <button onclick="lookupOverrideLocation()">Go</button>
      </div>
      <div class="override-divider">or <button class="use-gps-btn" onclick="useCurrentLocation()">use my current location</button></div>
      <p class="override-error" id="override-error" style="display:none;"></p>
    </div>
  </header>

  <div id="app">
    <!-- Dynamic forecast section (progressive enhancement) -->
    <section id="forecast-section" aria-live="polite">
      <h2 class="sr-only">Sap Forecast</h2>
      <noscript>
        <div class="noscript-notice">
          <p><strong>JavaScript is required for the live forecast.</strong></p>
          <p>Enable JavaScript and allow location access to see a personalized 7-day sap forecast. In the meantime, browse the tapping guides and resources below.</p>
        </div>
      </noscript>

      <div class="loading" id="loading">
        <div class="sap-loader">
          <div class="leaf">&#x1F341;</div>
          <div class="drops">
            <div class="drop"></div>
            <div class="drop"></div>
            <div class="drop"></div>
          </div>
        </div>
        <p>Detecting your location...</p>
        <div class="permission-hint" id="permission-hint" style="display:none;">
          <strong>Having trouble enabling location?</strong>
          <span id="permission-hint-detail"></span>
        </div>
      </div>

      <div class="error-state" id="error" style="display:none;">
        <p id="error-msg"></p>
        <button onclick="retry()">Try again</button>
        <div class="postal-fallback">
          <div class="postal-divider">or use a ZIP / postal code instead</div>
          <div class="postal-form">
            <input type="text" id="postal-code" placeholder="e.g. 05602 or K1A" aria-label="ZIP or postal code" autocomplete="postal-code">
            <button onclick="lookupPostalCode()">Go</button>
          </div>
        </div>
      </div>

      <div id="forecast-results" style="display:none;">
        <div class="map-container" id="map-container" style="display:none;">
          <iframe id="map-frame" width="100%" height="100%" frameborder="0"
            scrolling="no" loading="lazy" title="Map showing your location"></iframe>
        </div>

        <div class="card" id="recommendation-card">
          <h2>Best Tapping Window</h2>
          <div id="recommendation"></div>
        </div>

        <div class="card" id="season-info-card" style="display:none;">
          <h2>Season Timing</h2>
          <div id="season-info"></div>
        </div>

        <div class="card forecast-card">
          <h2>7-Day Forecast</h2>
          <p class="forecast-subtitle">Aggregated from multiple weather models. Tap any day to see per-source details.</p>
          <div class="forecast-list" id="forecast-list"></div>
        </div>
      </div>
    </section>

    <details class="feedback-collapsible">
      <summary class="feedback-toggle">&#x1F4AC; How are we doing?</summary>
      <div class="feedback-inner">
        <p class="feedback-callout">Sapcast is a new project and we&rsquo;re still tuning the forecast model and learning what&rsquo;s actually useful to tappers. Your feedback &mdash; even a quick note &mdash; makes a real difference.</p>
        <p class="feedback-prompt">Was this forecast helpful?</p>
        <div id="feedback-form">
          <div class="feedback-buttons">
            <button class="feedback-btn" id="fb-helpful" onclick="selectFeedback('helpful')">&#128077; Yes, thanks!</button>
            <button class="feedback-btn" id="fb-not-helpful" onclick="selectFeedback('not_helpful')">&#128078; It could use some work</button>
          </div>
          <div class="feedback-detail">
            <textarea id="feedback-text" placeholder="Any comments? (optional)" rows="2"></textarea>
            <button class="feedback-submit-btn" onclick="sendFeedback()">Send feedback</button>
          </div>
        </div>
        <div id="feedback-thanks-state" style="display:none;">
          <p class="feedback-thanks">Thanks for your feedback!</p>
          <button class="feedback-change-btn" onclick="resetFeedback()">Change your feedback</button>
        </div>
      </div>
    </details>

    <!-- Static content (always visible, no JS needed) -->
    <main>
      ${HOW_IT_WORKS_HTML}

      ${TAPPING_GUIDES_HTML}
    </main>

    <footer>
      ${SOURCES_FOOTER_HTML}
    </footer>
  </div>
</div>

<script>
(function() {
  let forecastData = null;
  let unit = 'C';

  function safeCapture(event, props) {
    if (typeof posthog !== 'undefined') {
      posthog.capture(event, props || {});
    }
  }

  function toF(c) {
    return c !== null ? (c * 9/5) + 32 : null;
  }

  function tempStr(c) {
    if (c === null) return '--';
    const v = unit === 'F' ? toF(c) : c;
    return Math.round(v) + '°' + unit;
  }

  function ratingLabel(r) {
    return r.charAt(0).toUpperCase() + r.slice(1);
  }

  function dayName(dateStr) {
    const d = new Date(dateStr + 'T12:00:00');
    return d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
  }

  function formatWindowDates(start, end) {
    const s = new Date(start + 'T12:00:00');
    const e = new Date(end + 'T12:00:00');
    const opts = { month: 'short', day: 'numeric' };
    if (start === end) return s.toLocaleDateString('en-US', { weekday: 'short', ...opts });
    return s.toLocaleDateString('en-US', opts) + ' – ' + e.toLocaleDateString('en-US', opts);
  }

  const recIcons = {
    tap_now: '\u{1F3AF}',
    upcoming: '\u{1F4C5}',
    no_window: '\u{1F32B}',
    season_over: '\u{2600}',
    too_cold: '\u{2744}',
    off_season: '\u{1F4C6}'
  };

  function render() {
    if (!forecastData) return;
    const d = forecastData;

    // Current conditions (in header)
    document.getElementById('current-temp').textContent = tempStr(d.current.temperature);
    document.getElementById('current-summary').textContent = d.current.summary;
    document.getElementById('header-current').style.display = 'flex';

    // Recommendation
    const recEl = document.getElementById('recommendation');
    const rec = d.recommendation;
    let recHTML = '<div class="recommendation-box rec-' + rec.type + '">';
    recHTML += '<span class="rec-icon">' + (recIcons[rec.type] || '') + '</span>';
    recHTML += '<div>';
    recHTML += '<div style="font-weight:600;">' + rec.message + '</div>';
    if (d.bestWindow && rec.type !== 'off_season' && rec.type !== 'season_over') {
      recHTML += '<div class="window-dates" style="margin-top:6px;">'
        + formatWindowDates(d.bestWindow.startDate, d.bestWindow.endDate) + '</div>';
      recHTML += '<div class="window-detail">'
        + d.bestWindow.length + ' day' + (d.bestWindow.length > 1 ? 's' : '')
        + ' of favorable conditions</div>';
    }
    recHTML += '</div></div>';
    recEl.innerHTML = recHTML;

    // Season info
    if (d.seasonInfo) {
      var siEl = document.getElementById('season-info');
      siEl.innerHTML = '<div class="season-info-box">'
        + '<div>' + d.seasonInfo.message + '</div>'
        + '<div class="season-info-dates">'
        + (d.seasonInfo.opensDate ? '<span><strong>Opens:</strong> ' + dayName(d.seasonInfo.opensDate) + '</span>' : '')
        + '<span><strong>Tap by:</strong> ' + dayName(d.seasonInfo.tapByDate) + '</span>'
        + '<span><strong>Season end:</strong> ' + dayName(d.seasonInfo.seasonEndDate) + '</span>'
        + '</div></div>';
      document.getElementById('season-info-card').style.display = '';
    }

    // 7-day forecast
    const listEl = document.getElementById('forecast-list');
    listEl.innerHTML = '';
    d.days.forEach(function(day) {
      const wrapper = document.createElement('div');
      wrapper.className = 'forecast-day-wrapper';

      const row = document.createElement('div');
      row.className = 'forecast-day ' + day.rating;
      row.innerHTML =
        '<span class="day-name">' + dayName(day.date) + '</span>' +
        '<span class="temps"><span class="temp-low">' + tempStr(day.tempLow) + '</span><span class="temp-arrow">\u2192</span><span class="temp-high">' + tempStr(day.tempHigh) + '</span></span>' +
        '<span class="day-rating ' + day.rating + '">' + ratingLabel(day.rating) + '</span>';

      // Build source detail panel
      var detailHTML = '';
      var sourceNames = d.sources ? Object.keys(d.sources) : [];
      sourceNames.forEach(function(name) {
        var sd = d.sources[name][day.date];
        if (sd) {
          detailHTML +=
            '<div class="source-row">' +
            '<span class="source-name">' + name + '</span>' +
            '<span class="source-temps"><span class="temp-low">' + tempStr(sd.tempLow) + '</span><span class="temp-arrow">\u2192</span><span class="temp-high">' + tempStr(sd.tempHigh) + '</span></span>' +
            '</div>';
        }
      });

      var detail = document.createElement('div');
      detail.className = 'source-detail';
      detail.innerHTML = detailHTML;

      row.addEventListener('click', function() {
        detail.classList.toggle('open');
      });

      wrapper.appendChild(row);
      wrapper.appendChild(detail);
      listEl.appendChild(wrapper);
    });
  }

  window.setUnit = function(u) {
    if (u !== unit) {
      safeCapture('unit_changed', { to_unit: u });
    }
    unit = u;
    document.getElementById('btn-c').className = u === 'C' ? 'active' : '';
    document.getElementById('btn-f').className = u === 'F' ? 'active' : '';
    render();
  };

  var locationTimer = null;

  function detectOS() {
    var ua = navigator.userAgent;
    if (/iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) {
      return 'ios';
    }
    if (/Android/.test(ua)) {
      return 'android';
    }
    return 'other';
  }

  function permissionHintHTML(os) {
    if (os === 'ios') {
      return 'On iPhone or iPad, go to <strong style="display:inline;color:inherit;">Settings \u2192 Privacy &amp; Security \u2192 Location Services</strong> and make sure your browser can access your location. '
        + '<a href="https://support.apple.com/en-ca/102647" target="_blank" rel="noopener">Apple support article \u2192</a>';
    }
    if (os === 'android') {
      return 'On Android, tap the lock icon in your browser\u2019s address bar and allow Location, or go to '
        + '<strong style="display:inline;color:inherit;">Settings \u2192 Location</strong> and make sure it\u2019s enabled. '
        + '<a href="https://support.google.com/accounts/answer/3467281?hl=en" target="_blank" rel="noopener">Google support article \u2192</a>';
    }
    return 'Check your browser\u2019s address bar for a location permission prompt, or look in your browser settings to allow location access for this site.';
  }

  function showPermissionHint() {
    var hint = document.getElementById('permission-hint');
    document.getElementById('permission-hint-detail').innerHTML = permissionHintHTML(detectOS());
    hint.style.display = 'block';
  }

  function clearLocationTimer() {
    if (locationTimer) {
      clearTimeout(locationTimer);
      locationTimer = null;
    }
    document.getElementById('permission-hint').style.display = 'none';
  }

  function showError(msg, helpHTML) {
    clearLocationTimer();
    document.getElementById('loading').style.display = 'none';
    document.getElementById('forecast-results').style.display = 'none';
    var errorEl = document.getElementById('error');
    errorEl.style.display = 'block';
    document.getElementById('error-msg').textContent = msg;
    var existingHelp = errorEl.querySelector('.permission-help');
    if (existingHelp) existingHelp.remove();
    if (helpHTML) {
      var help = document.createElement('div');
      help.className = 'permission-hint permission-help';
      help.style.margin = '16px auto 0';
      help.innerHTML = '<strong>Having trouble?</strong><span>' + helpHTML + '</span>';
      errorEl.insertBefore(help, errorEl.querySelector('button'));
    }
  }

  function showContent() {
    document.getElementById('loading').style.display = 'none';
    document.getElementById('error').style.display = 'none';
    document.getElementById('forecast-results').style.display = 'block';
  }

  async function fetchForecast(lat, lon, label) {
    document.getElementById('loading').style.display = 'block';
    document.getElementById('loading').querySelector('p').textContent = 'Fetching forecast...';

    try {
      const resp = await fetch('/api/forecast?lat=' + lat + '&lon=' + lon);
      if (!resp.ok) {
        const body = await resp.json().catch(function() { return {}; });
        throw new Error(body.error || 'Failed to load forecast');
      }
      forecastData = await resp.json();
      document.getElementById('loc-text').textContent =
        label || (lat.toFixed(1) + ', ' + lon.toFixed(1));
      document.getElementById('header-bar').style.display = 'flex';
      document.getElementById('location-override').style.display = 'none';

      var delta = 0.05;
      var bbox = (lon - delta) + ',' + (lat - delta) + ',' +
                 (lon + delta) + ',' + (lat + delta);
      var mapUrl = 'https://www.openstreetmap.org/export/embed.html'
        + '?bbox=' + bbox + '&layer=mapnik&marker=' + lat + ',' + lon;
      document.getElementById('map-frame').src = mapUrl;
      document.getElementById('map-container').style.display = 'block';

      showContent();
      render();
      safeCapture('forecast_loaded', {
        recommendation_type: forecastData.recommendation.type,
        best_window_days: forecastData.bestWindow ? forecastData.bestWindow.length : 0,
        cached: forecastData.cached,
      });
    } catch (err) {
      safeCapture('forecast_error', { error_type: 'api_error' });
      showError(err.message);
    }
  }

  function getLocation() {
    if (!navigator.geolocation) {
      showError('Geolocation is not supported by your browser.');
      return;
    }

    locationTimer = setTimeout(showPermissionHint, 13000);

    navigator.geolocation.getCurrentPosition(
      function(pos) {
        clearLocationTimer();
        fetchForecast(pos.coords.latitude, pos.coords.longitude);
      },
      function(err) {
        switch (err.code) {
          case err.PERMISSION_DENIED:
            safeCapture('forecast_error', { error_type: 'geolocation_denied' });
            showError('Location permission denied. Please allow location access and try again.', permissionHintHTML(detectOS()));
            break;
          case err.POSITION_UNAVAILABLE:
            safeCapture('forecast_error', { error_type: 'geolocation_unavailable' });
            showError('Location unavailable. Please try again.');
            break;
          case err.TIMEOUT:
            safeCapture('forecast_error', { error_type: 'geolocation_timeout' });
            showError('Location request timed out. Please try again.');
            break;
          default:
            safeCapture('forecast_error', { error_type: 'geolocation_unknown' });
            showError('Could not detect your location.');
        }
      },
      { enableHighAccuracy: false, timeout: 30000, maximumAge: 300000 }
    );
  }

  window.retry = function() {
    clearLocationTimer();
    document.getElementById('error').style.display = 'none';
    document.getElementById('loading').style.display = 'block';
    document.getElementById('loading').querySelector('p').textContent = 'Detecting your location...';
    getLocation();
  };

  window.toggleLocationOverride = function() {
    var panel = document.getElementById('location-override');
    var visible = panel.style.display !== 'none';
    panel.style.display = visible ? 'none' : 'block';
    if (!visible) {
      document.getElementById('override-error').style.display = 'none';
      document.getElementById('postal-code-override').value = '';
      document.getElementById('postal-code-override').focus();
    }
  };

  window.useCurrentLocation = function() {
    document.getElementById('location-override').style.display = 'none';
    document.getElementById('forecast-results').style.display = 'none';
    document.getElementById('loading').style.display = 'block';
    document.getElementById('loading').querySelector('p').textContent = 'Detecting your location...';
    clearLocationTimer();
    getLocation();
  };

  window.lookupOverrideLocation = function() {
    var codeEl = document.getElementById('postal-code-override');
    var code = codeEl.value.trim();
    if (!code) {
      codeEl.focus();
      return;
    }
    codeEl.blur();
    var errEl = document.getElementById('override-error');
    errEl.style.display = 'none';
    var country = /^[A-Za-z]/.test(code) ? 'ca' : 'us';
    document.getElementById('loading').style.display = 'block';
    document.getElementById('loading').querySelector('p').textContent = 'Looking up location...';
    document.getElementById('forecast-results').style.display = 'none';
    fetch('/api/geocode?postalCode=' + encodeURIComponent(code) + '&country=' + country)
      .then(function(resp) {
        if (!resp.ok) return resp.json().then(function(b) { throw new Error(b.error || 'Postal code not found'); });
        return resp.json();
      })
      .then(function(geo) {
        safeCapture('postal_code_lookup', { country: country, cached: geo.cached, source: 'override' });
        fetchForecast(geo.lat, geo.lon, code.toUpperCase());
      })
      .catch(function(err) {
        safeCapture('forecast_error', { error_type: 'postal_code_error' });
        // Restore the existing forecast and show error inline in the panel
        document.getElementById('loading').style.display = 'none';
        document.getElementById('forecast-results').style.display = 'block';
        errEl.textContent = err.message || 'Could not look up that postal code.';
        errEl.style.display = 'block';
        codeEl.focus();
      });
  };

  window.lookupPostalCode = function() {
    var codeEl = document.getElementById('postal-code');
    var code = codeEl.value.trim();

    if (!code) {
      codeEl.focus();
      return;
    }
    codeEl.blur();

    // Auto-detect: Canadian postal codes start with a letter, US ZIPs start with a digit
    var country = /^[A-Za-z]/.test(code) ? 'ca' : 'us';

    clearLocationTimer();
    document.getElementById('error').style.display = 'none';
    document.getElementById('loading').style.display = 'block';
    document.getElementById('loading').querySelector('p').textContent = 'Looking up postal code...';

    fetch('/api/geocode?postalCode=' + encodeURIComponent(code) + '&country=' + country)
      .then(function(resp) {
        if (!resp.ok) return resp.json().then(function(b) { throw new Error(b.error || 'Postal code not found'); });
        return resp.json();
      })
      .then(function(geo) {
        safeCapture('postal_code_lookup', { country: country, cached: geo.cached });
        fetchForecast(geo.lat, geo.lon);
      })
      .catch(function(err) {
        safeCapture('forecast_error', { error_type: 'postal_code_error' });
        showError(err.message || 'Could not look up that postal code.');
      });
  };

  window._feedbackType = null;

  window.selectFeedback = function(type) {
    window._feedbackType = window._feedbackType === type ? null : type;
    document.getElementById('fb-helpful').classList.toggle('selected', window._feedbackType === 'helpful');
    document.getElementById('fb-not-helpful').classList.toggle('selected', window._feedbackType === 'not_helpful');
  };

  window.sendFeedback = function() {
    var comment = document.getElementById('feedback-text').value.trim();
    safeCapture('feedback_submitted', {
      rating: window._feedbackType || null,
      comment: comment || null,
    });
    document.getElementById('feedback-form').style.display = 'none';
    document.getElementById('feedback-thanks-state').style.display = 'block';
  };

  window.resetFeedback = function() {
    window._feedbackType = null;
    document.getElementById('fb-helpful').classList.remove('selected');
    document.getElementById('fb-not-helpful').classList.remove('selected');
    document.getElementById('feedback-text').value = '';
    document.getElementById('feedback-form').style.display = '';
    document.getElementById('feedback-thanks-state').style.display = 'none';
  };

  document.getElementById('postal-code').addEventListener('keydown', function(e) {
    if (e.key === 'Enter') lookupPostalCode();
  });
  document.getElementById('postal-code-override').addEventListener('keydown', function(e) {
    if (e.key === 'Enter') lookupOverrideLocation();
  });

  if ('requestIdleCallback' in window) {
    requestIdleCallback(getLocation, { timeout: 2000 });
  } else {
    setTimeout(getLocation, 1000);
  }
})();
</script>
</body>
</html>`;
}

// ── Hosted demo page ────────────────────────────────────────────────────────
//
// Sapcast is only useful during the few-week tapping season, so an off-season
// visitor who lands on sapcast.ca sees nothing but "poor" days. /demo is a
// standalone page — same UI, same scoring code — seeded with the canned
// DEMO_SCENARIOS above instead of a live weather fetch, so it can make the
// case for the tool year-round.

const DEMO_SCENARIO_ORDER = ['tap-now', 'upcoming', 'marginal', 'too-cold', 'off-season', 'early-start', 'season-over'];

const DEMO_TAB_LABELS: Record<string, string> = {
  'tap-now': 'Tap now',
  upcoming: 'Coming this week',
  marginal: 'One good day',
  'too-cold': 'Still frozen solid',
  'off-season': 'Too early',
  'early-start': 'Early start',
  'season-over': "Season's over",
};

const DEMO_CAPTIONS: Record<string, string> = {
  'off-season': "Mid-December, and the forecast looks like a sugaring week — nights below freezing, days in the thaw. Don't fall for it. The trees aren't set up for a sap season yet, and a taphole drilled now will have dried up long before the real runs in late winter. Sapcast knows roughly when the season opens at your latitude and won't talk you into tapping months early.",
  'early-start': "It's a couple of weeks before the season usually opens here, but the forecast shows a solid multi-day run. Seasons have been creeping earlier, so when the weather makes a real case, Sapcast lets it win — with a heads-up that tapholes only last about four weeks, so tapping early can cost you the last runs of the year.",
  'tap-now': "This is the week you want. Five nights below freezing in a row, each day climbing back into the thaw — that's a proper run, not a fluke. I've had five-day stretches like this out-produce the two weeks around them combined. If your taps aren't in yet, this is the forecast that gets you off the couch.",
  upcoming: "Nothing worth tapping for yet, but Friday starts a real three-day run. I'd use these few days to actually get taps in and buckets hung, so I'm not scrambling on the first good morning — waiting for the freeze-thaw to show up before you go drill holes is how you miss the first day of a run.",
  marginal: "There's one good day buried in here, and normally I'd tell you to sit on your hands. One day alone barely fills a bucket — I've tapped for exactly this kind of day before and gotten a liter for the trouble, plus a hole in a tree I didn't need yet. This is the forecast being honest instead of talking you into something.",
  'too-cold': "Nothing's thawing — daytime highs never crack 2°C, so nothing is going to move no matter how many buckets you hang. I've made the drive out in weather like this because the calendar said ‘sugaring season’ and come back with bare taps. The tree doesn't care what the calendar says, only what the thermometer does.",
  'season-over': "No freezing nights left anywhere in the week. Once that happens the flow doesn't come back — this is your sign to pull the taps, not wait it out. Buds are usually close behind, and sap collected after bud break turns the syrup off-flavor, so there's a real cost to leaving taps in past this point.",
};

function getDemoHTML(posthogKey?: string): string {
  const phSnippet = posthogSnippet(posthogKey);

  const demoData: Record<string, ForecastResult> = {};
  for (const name of DEMO_SCENARIO_ORDER) {
    demoData[name] = buildDemoForecast(name);
  }

  const tabsHTML = DEMO_SCENARIO_ORDER.map((name, i) =>
    `<button class="scenario-tab${i === 0 ? ' active' : ''}" data-scenario="${name}" onclick="setScenario('${name}')">${DEMO_TAB_LABELS[name]}</button>`
  ).join('\n        ');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><text y='.9em' font-size='90'>🍁</text></svg>">
<title>Sapcast — See It In Action</title>
<meta name="description" content="A live look at Sapcast's tapping forecast — real scoring code, a hand-picked week — so you can see how it works before the season starts.">
<meta property="og:title" content="Sapcast — See It In Action">
<meta property="og:description" content="A live look at Sapcast's tapping forecast — real scoring code, a hand-picked week — so you can see how it works before the season starts.">
<meta property="og:type" content="website">
<meta name="twitter:card" content="summary">
<meta name="twitter:title" content="Sapcast — See It In Action">
<meta name="twitter:description" content="A live look at Sapcast's tapping forecast — real scoring code, a hand-picked week — so you can see how it works before the season starts.">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="preload" as="style" href="https://fonts.googleapis.com/css2?family=Fraunces:opsz,wght@9..144,400;9..144,700&family=Outfit:wght@400;500;600;700&display=swap">
<link href="https://fonts.googleapis.com/css2?family=Fraunces:opsz,wght@9..144,400;9..144,700&family=Outfit:wght@400;500;600;700&display=swap" rel="stylesheet" media="print" onload="this.media='all'">
<noscript><link href="https://fonts.googleapis.com/css2?family=Fraunces:opsz,wght@9..144,400;9..144,700&family=Outfit:wght@400;500;600;700&display=swap" rel="stylesheet"></noscript>
${phSnippet}
<style>${PAGE_STYLES}
  .demo-intro p {
    margin-bottom: 12px;
    color: #4a4038;
  }

  .demo-intro p:last-child {
    margin-bottom: 0;
  }

  .scenario-tabs {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    margin-bottom: 14px;
  }

  .scenario-tab {
    padding: 8px 14px;
    border: 1px solid #d4cdc6;
    background: #fff;
    border-radius: 20px;
    cursor: pointer;
    font-family: inherit;
    font-size: 0.84rem;
    font-weight: 500;
    color: #2c2520;
    transition: background 0.15s, border-color 0.15s, color 0.15s;
  }

  .scenario-tab:hover {
    border-color: #8B6F47;
  }

  .scenario-tab.active {
    background: #8B6F47;
    border-color: #8B6F47;
    color: #fff;
  }

  .scenario-caption {
    color: #4a4038;
    font-size: 0.92rem;
    border-top: 1px solid #ece7e0;
    padding-top: 12px;
  }

  .demo-footer-cta {
    margin-top: 10px;
  }
</style>
</head>
<body>
<div class="container">
  <header>
    <h1>Sapcast</h1>
    <p>See it in action — no location needed, no waiting for winter</p>
    <p style="margin-top:6px;"><a href="/" style="color:#6d6157;font-size:0.82rem;text-decoration:underline;text-underline-offset:2px;">← Back to the real forecast</a></p>
  </header>

  <div id="app">
    <div class="card demo-intro">
      <p>It's August. There's no freeze-thaw happening anywhere right now, so if you opened the real forecast today it would just tell you every day is poor and leave it at that — true, but useless.</p>
      <p>This page is what the real app looks like in the middle of a good week. The temperatures below are made up; the ratings, the recommendation, and the tap-by dates are not — they're the same scoring code that runs on sapcast.ca every morning during sugaring season, just fed a week I picked instead of one it fetched.</p>
      <p>I built this after a few seasons of checking five different weather sites every morning and still guessing wrong. &ldquo;-2&deg;C&rdquo; doesn't tell you anything by itself — what matters is whether last night froze hard, whether today actually thaws, and whether that keeps happening for more than a day. That's the only thing this tool computes.</p>
    </div>

    <div class="card demo-switcher">
      <h2>Try a week</h2>
      <div class="scenario-tabs" id="scenario-tabs">
        ${tabsHTML}
      </div>
      <p class="scenario-caption" id="scenario-caption"></p>
    </div>

    <div id="forecast-results">
      <div class="header-current" id="header-current" style="display:none;margin-bottom:12px;">
        <span class="header-temp" id="current-temp"></span>
        <span class="header-sep">&middot;</span>
        <span id="current-summary"></span>
      </div>

      <div class="card" id="recommendation-card">
        <h2>Best Tapping Window</h2>
        <div id="recommendation"></div>
      </div>

      <div class="card" id="season-info-card">
        <h2>Season Timing</h2>
        <div id="season-info"></div>
      </div>

      <div class="card forecast-card">
        <h2>7-Day Forecast</h2>
        <p class="forecast-subtitle">Aggregated from multiple weather models. Tap any day to see per-source details.</p>
        <div class="forecast-list" id="forecast-list"></div>
      </div>
    </div>

    <main>
      ${HOW_IT_WORKS_HTML}

      ${TAPPING_GUIDES_HTML}
    </main>

    <footer>
      ${SOURCES_FOOTER_HTML}
      <p class="footer-note demo-footer-cta">
        None of this is hypothetical once the season starts — same page, same code, live
        weather instead of a scenario I picked. <a href="/" target="_self">Bookmark sapcast.ca</a>
        and open it again the first cold morning in late winter.
      </p>
    </footer>
  </div>
</div>

<script>
(function() {
  var DEMO_DATA = ${JSON.stringify(demoData)};
  var CAPTIONS = ${JSON.stringify(DEMO_CAPTIONS)};
  var forecastData = null;
  var unit = 'C';

  function safeCapture(event, props) {
    if (typeof posthog !== 'undefined') {
      posthog.capture(event, props || {});
    }
  }

  function toF(c) {
    return c !== null ? (c * 9/5) + 32 : null;
  }

  function tempStr(c) {
    if (c === null) return '--';
    var v = unit === 'F' ? toF(c) : c;
    return Math.round(v) + '°' + unit;
  }

  function ratingLabel(r) {
    return r.charAt(0).toUpperCase() + r.slice(1);
  }

  function dayName(dateStr) {
    var d = new Date(dateStr + 'T12:00:00');
    return d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
  }

  function formatWindowDates(start, end) {
    var s = new Date(start + 'T12:00:00');
    var e = new Date(end + 'T12:00:00');
    var opts = { month: 'short', day: 'numeric' };
    if (start === end) return s.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
    return s.toLocaleDateString('en-US', opts) + ' – ' + e.toLocaleDateString('en-US', opts);
  }

  var recIcons = {
    tap_now: '\\u{1F3AF}',
    upcoming: '\\u{1F4C5}',
    no_window: '\\u{1F32B}',
    season_over: '\\u{2600}',
    too_cold: '\\u{2744}',
    off_season: '\\u{1F4C6}'
  };

  function render() {
    if (!forecastData) return;
    var d = forecastData;

    document.getElementById('current-temp').textContent = tempStr(d.current.temperature);
    document.getElementById('current-summary').textContent = d.current.summary;
    document.getElementById('header-current').style.display = 'flex';

    var recEl = document.getElementById('recommendation');
    var rec = d.recommendation;
    var recHTML = '<div class="recommendation-box rec-' + rec.type + '">';
    recHTML += '<span class="rec-icon">' + (recIcons[rec.type] || '') + '</span>';
    recHTML += '<div>';
    recHTML += '<div style="font-weight:600;">' + rec.message + '</div>';
    if (d.bestWindow && rec.type !== 'off_season' && rec.type !== 'season_over') {
      recHTML += '<div class="window-dates" style="margin-top:6px;">'
        + formatWindowDates(d.bestWindow.startDate, d.bestWindow.endDate) + '</div>';
      recHTML += '<div class="window-detail">'
        + d.bestWindow.length + ' day' + (d.bestWindow.length > 1 ? 's' : '')
        + ' of favorable conditions</div>';
    }
    recHTML += '</div></div>';
    recEl.innerHTML = recHTML;

    if (d.seasonInfo) {
      var siEl = document.getElementById('season-info');
      siEl.innerHTML = '<div class="season-info-box">'
        + '<div>' + d.seasonInfo.message + '</div>'
        + '<div class="season-info-dates">'
        + (d.seasonInfo.opensDate ? '<span><strong>Opens:</strong> ' + dayName(d.seasonInfo.opensDate) + '</span>' : '')
        + '<span><strong>Tap by:</strong> ' + dayName(d.seasonInfo.tapByDate) + '</span>'
        + '<span><strong>Season end:</strong> ' + dayName(d.seasonInfo.seasonEndDate) + '</span>'
        + '</div></div>';
      document.getElementById('season-info-card').style.display = '';
    }

    var listEl = document.getElementById('forecast-list');
    listEl.innerHTML = '';
    d.days.forEach(function(day) {
      var wrapper = document.createElement('div');
      wrapper.className = 'forecast-day-wrapper';

      var row = document.createElement('div');
      row.className = 'forecast-day ' + day.rating;
      row.innerHTML =
        '<span class="day-name">' + dayName(day.date) + '</span>' +
        '<span class="temps"><span class="temp-low">' + tempStr(day.tempLow) + '</span><span class="temp-arrow">\\u2192</span><span class="temp-high">' + tempStr(day.tempHigh) + '</span></span>' +
        '<span class="day-rating ' + day.rating + '">' + ratingLabel(day.rating) + '</span>';

      var detailHTML = '';
      var sourceNames = d.sources ? Object.keys(d.sources) : [];
      sourceNames.forEach(function(name) {
        var sd = d.sources[name][day.date];
        if (sd) {
          detailHTML +=
            '<div class="source-row">' +
            '<span class="source-name">' + name + '</span>' +
            '<span class="source-temps"><span class="temp-low">' + tempStr(sd.tempLow) + '</span><span class="temp-arrow">\\u2192</span><span class="temp-high">' + tempStr(sd.tempHigh) + '</span></span>' +
            '</div>';
        }
      });

      var detail = document.createElement('div');
      detail.className = 'source-detail';
      detail.innerHTML = detailHTML;

      row.addEventListener('click', function() {
        detail.classList.toggle('open');
      });

      wrapper.appendChild(row);
      wrapper.appendChild(detail);
      listEl.appendChild(wrapper);
    });
  }

  window.setScenario = function(name) {
    if (!DEMO_DATA[name]) return;
    forecastData = DEMO_DATA[name];
    document.querySelectorAll('.scenario-tab').forEach(function(btn) {
      btn.classList.toggle('active', btn.getAttribute('data-scenario') === name);
    });
    document.getElementById('scenario-caption').textContent = CAPTIONS[name] || '';
    render();
    safeCapture('demo_scenario_viewed', { scenario: name });
  };

  setScenario('${DEMO_SCENARIO_ORDER[0]}');
})();
</script>
</body>
</html>`;
}

// ── Worker entry point ─────────────────────────────────────────────────────

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/api/forecast') {
      return handleForecast(request, env);
    }

    if (url.pathname === '/api/geocode') {
      return handleGeocode(request, env);
    }

    if (url.pathname === '/robots.txt') {
      return new Response('User-agent: *\nAllow: /\n', {
        headers: {
          'Content-Type': 'text/plain',
          'Cache-Control': 'public, max-age=86400',
        },
      });
    }

    if (url.pathname === '/demo') {
      return new Response(getDemoHTML(env.POSTHOG_API_KEY), {
        headers: { 'Content-Type': 'text/html;charset=UTF-8' },
      });
    }

    // Serve frontend for all other routes
    return new Response(getHTML(env.POSTHOG_API_KEY), {
      headers: { 'Content-Type': 'text/html;charset=UTF-8' },
    });
  },
};
