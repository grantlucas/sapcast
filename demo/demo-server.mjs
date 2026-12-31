// Sapcast demo server — synthetic mid-season forecasts for screenshots and
// manual UI review.
//
// Sapcast is only useful for a few weeks a year. Outside the season
// there is no freeze-thaw in the live forecast, so every day rates "poor" and
// most of the UI can't be exercised. This server proxies the real frontend
// from `wrangler dev` but answers /api/forecast with a Demo Scenario.
//
// The Demo Scenarios and their Forecast builder live in the Demo module
// (`src/demo.ts`), their single home, shared with the hosted /demo page. Add
// or tune a scenario there and it shows up here too. Only the temperatures
// are fabricated: the Demo module runs them through the production scoring
// and season code, so ratings, the Best Window, the Recommendation and the
// season dates are whatever the production code computes.
//
// Usage:
//   1. npm run dev                  # real worker on :8787
//   2. node demo/demo-server.mjs    # this proxy on :8788
//   3. open http://localhost:8788
//
// Endpoints:
//   GET /_scenarios          list scenarios and the recommendation each yields
//   GET /_scenario/<name>    switch the active scenario
//
// Requires Node 22.18+ or 23.6+, where TypeScript type stripping is enabled by
// default (this file imports ../src/demo.ts directly).

import http from 'node:http';
import {
  DEMO_SCENARIOS,
  DEMO_SCENARIO_ORDER,
  DEMO_TODAY,
  buildDemoForecast,
} from '../src/demo.ts';

const UPSTREAM = process.env.SAPCAST_UPSTREAM ?? 'http://127.0.0.1:8787';
const PORT = Number(process.env.PORT ?? 8788);

// buildDemoForecast falls back to tap-now for an unknown name, so check the
// name here to keep the 404 for a scenario that doesn't exist.
const isScenario = (name) => Object.hasOwn(DEMO_SCENARIOS, name);

let active = 'tap-now';

const json = (res, body, status = 200) => {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);

  if (url.pathname.startsWith('/_scenario/')) {
    const name = url.pathname.slice('/_scenario/'.length);
    if (!isScenario(name)) {
      return json(res, { error: 'unknown scenario', known: DEMO_SCENARIO_ORDER }, 404);
    }
    active = name;
    const f = buildDemoForecast(name);
    return json(res, { active, recommendation: f.recommendation, bestWindow: f.bestWindow });
  }

  if (url.pathname === '/_scenarios') {
    return json(
      res,
      DEMO_SCENARIO_ORDER.map((name) => {
        const sc = DEMO_SCENARIOS[name];
        const f = buildDemoForecast(name);
        return {
          name,
          label: sc.label,
          today: sc.today ?? DEMO_TODAY,
          type: f.recommendation.type,
          message: f.recommendation.message,
          ratings: f.days.map((d) => d.rating),
        };
      }),
    );
  }

  if (url.pathname === '/api/forecast') {
    return json(res, buildDemoForecast(active));
  }

  // Everything else — the frontend, /api/geocode — comes from the real worker.
  try {
    const upstream = await fetch(UPSTREAM + url.pathname + url.search, {
      headers: { 'User-Agent': req.headers['user-agent'] ?? 'sapcast-demo' },
    });
    const body = Buffer.from(await upstream.arrayBuffer());
    res.writeHead(upstream.status, {
      'Content-Type': upstream.headers.get('content-type') ?? 'text/html',
    });
    res.end(body);
  } catch (err) {
    res.writeHead(502, { 'Content-Type': 'text/plain' });
    res.end('upstream unavailable: ' + err.message);
  }
});

server.listen(PORT, () => {
  console.log(`Sapcast demo on http://localhost:${PORT} (upstream ${UPSTREAM})`);
  console.log(`scenarios: ${DEMO_SCENARIO_ORDER.join(', ')}`);
});
